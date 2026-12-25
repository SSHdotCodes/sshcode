// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 hashing, random secret bytes, and constant-time digest comparison.
import * as NodeCrypto from "node:crypto";

import {
  AuthAccessTokenType,
  AuthOrchestrationReadScope,
  CommandId,
  LINK_LIMITS,
  type ThreadId,
  ThreadLinkError,
  type ThreadLinkRemoteEndedReason,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { hideSecretsFromReaders } from "@t3tools/shared/secretText";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readManagedEndpointBaseUrl } from "../cloud/config.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import { isDiskFullError } from "../persistence/retrySqliteFull.ts";
import type { RemoteLinkHostSeam } from "../orchestration-v2/RemoteLinkRuntime.ts";
import { parseLinkInviteUrl, parseLinkOrigin } from "./inviteUrl.ts";
import {
  alwaysOffLinkRequireGate,
  linkRequireGateFromE2eStore,
  type LinkRequireGate,
  type LinkRequireState,
} from "./LinkRuntime.ts";
import { RemoteLinksSwitch } from "./RemoteLinksSwitch.ts";

/**
 * Hosts Link invites at the computer’s T3 Connect managed endpoint.
 *
 * Invite and connection lifecycle:
 * - Persists ONLY SHA-256 hashes of one-time invite secrets and link bearer tokens (`link-host.json`,
 *   atomic 0600 write; boots locked down if corrupt).
 * - Link bearer tokens live strictly inside `LinkHost` (never in `SessionStore`), so a link device
 *   can never authenticate to owner HTTP or `/ws` routes.
 * - One-time redemption creates a `pending` device with a 4-digit match code; only explicit owner
 *   `approve` moves it to `approved`.
 * - Switching `remoteLinks` off or requiring end-to-end encryption (`on` / `locked`) immediately
 *   ends every live invite and link and refuses all new ones.
 */

export const LINK_HOST_STATE_FILE = "link-host.json";
export const LINK_HOST_INVITE_TTL_MS = 24 * 60 * 60 * 1_000;
export const LINK_HOST_ENDED_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const LINK_HOST_CONTACT_THROTTLE_MS = 10 * 60 * 1_000;
export const LINK_HOST_SAVE_RETRY_MS = 5_000;
export const LINK_HOST_MAX_LIVE_SHARES = 64;
export const LINK_HOST_MAX_ENDED = 256;

const LINK_BEARER_PREFIX = "t3link_";
const LINK_HOST_SECRET_RE = /^[\x21-\x7e]{1,512}$/;

type LinkHostEndReason = ThreadLinkRemoteEndedReason | "unlinked";

const LinkHostDeviceSchema = Schema.Struct({
  sessionId: Schema.String,
  tokenHash: Schema.String,
  matchCode: Schema.String,
  status: Schema.Literals(["pending", "approved"]),
  createdAt: Schema.Number,
  lastSeenAt: Schema.Number,
});

const LinkHostShareSchema = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  audience: Schema.Literals(["own", "other"]),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  inviteHash: Schema.optionalKey(Schema.String),
  device: Schema.optionalKey(LinkHostDeviceSchema),
});
type LinkHostShare = typeof LinkHostShareSchema.Type;

const LinkHostEndedSchema = Schema.Struct({
  id: Schema.String,
  endedAt: Schema.Number,
  inviteHash: Schema.optionalKey(Schema.String),
  tokenHash: Schema.optionalKey(Schema.String),
});

const LinkHostStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  shares: Schema.Array(LinkHostShareSchema),
  ended: Schema.Array(LinkHostEndedSchema),
});
type LinkHostState = typeof LinkHostStateSchema.Type;

const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(LinkHostStateSchema));
const encodeState = Schema.encodeSync(Schema.fromJsonString(LinkHostStateSchema));

const emptyState: LinkHostState = { version: 1, shares: [], ended: [] };

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const constantTimeHexEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  return NodeCrypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
};

const randomBase64Url = (bytes: number): string =>
  NodeCrypto.randomBytes(bytes).toString("base64url");

const isRequireBlocked = (state: LinkRequireState): boolean => state === "on" || state === "locked";

/** Normalized `https://<host>` origin accepted by `parseLinkInviteUrl`, or `null`. */
export const normalizeLinkHostOrigin = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (trimmed.length === 0) return null;
  const parsed = parseLinkOrigin(trimmed);
  return parsed?.origin ?? null;
};

/** Escapes special regex metacharacters. */
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const COMMON_IDENTIFIER_WORDS = new Set([
  "home",
  "user",
  "users",
  "root",
  "admin",
  "local",
  "localhost",
  "work",
  "code",
  "app",
  "dev",
  "src",
  "tmp",
  "desktop",
  "documents",
  "downloads",
]);

/** Redactor that strips the host machine's home path, local identifiers, emails, and private LAN/tailnet hostnames. */
export const makeLinkHostRedactor = (input: {
  readonly homeDir?: string;
  readonly identifiers: ReadonlyArray<string>;
}): ((text: string) => string) => {
  const home = input.homeDir?.trim().replace(/\/+$/u, "") ?? "";
  const homePattern = home.length >= 2 ? new RegExp(escapeRegex(home), "giu") : undefined;
  const terms = [
    ...new Set(
      input.identifiers
        .map((v) => v.trim())
        .filter((v) => v.length >= 3 && !COMMON_IDENTIFIER_WORDS.has(v.toLowerCase())),
    ),
  ]
    .sort((a, b) => b.length - a.length)
    .map((term) => new RegExp(`(?<![\\w-])${escapeRegex(term)}(?![\\w-])`, "giu"));

  return (text: string): string => {
    let out = hideSecretsFromReaders(text);
    if (homePattern) out = out.replace(homePattern, "~");
    out = out
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, "[email]")
      .replace(/\b[a-z0-9.-]+\.(?:ts\.net|local|lan)\b/giu, "[host]");
    for (const pattern of terms) out = out.replace(pattern, "<host>");
    return out;
  };
};

export interface LinkHostRedeemResult {
  readonly access_token: string;
  readonly issued_token_type: typeof AuthAccessTokenType;
  readonly token_type: "Bearer";
  readonly expires_in: number;
  readonly scope: string;
  readonly match_code: string;
}

export class LinkHostRedeemError extends Schema.TaggedError<LinkHostRedeemError>()(
  "LinkHostRedeemError",
  {
    reason: Schema.Literals(["off", "encryption-required", "ended", "invalid"]),
  },
) {}

export interface LinkHostAuthorizedDevice {
  readonly shareId: string;
  readonly sessionId: string;
  readonly matchCode: string;
  readonly approved: boolean;
}

export interface LinkHostEndNotice {
  readonly shareId: string;
  readonly threadId: ThreadId;
  readonly reason: LinkHostEndReason;
  readonly unlinkLocally: boolean;
}

export interface LinkHostShape {
  readonly seam: RemoteLinkHostSeam;
  readonly redactor: Effect.Effect<(text: string) => string>;
  readonly pendingRequests: Stream.Stream<{
    readonly linkId: CommandId;
    readonly matchCode: string;
  }>;
  readonly linkEnds: Stream.Stream<{
    readonly linkId: CommandId;
    readonly reason: ThreadLinkRemoteEndedReason;
  }>;
  readonly linkEndsInternal: Stream.Stream<LinkHostEndNotice>;
  readonly invitesReady: Effect.Effect<boolean>;
  readonly inviteChanges: Stream.Stream<void>;
  readonly ownsLink: (linkId: string) => Effect.Effect<boolean>;
  readonly anyLiveLink: Effect.Effect<boolean>;
  /** Managed T3 Connect endpoint hostname (lowercase), or `null` when signed out. */
  readonly endpointHost?: Effect.Effect<string | null>;
  readonly redeemInvite: (
    secret: string,
  ) => Effect.Effect<LinkHostRedeemResult, LinkHostRedeemError>;
  readonly authorizeSocket: (
    bearerToken: string,
  ) => Effect.Effect<LinkHostAuthorizedDevice | "ended" | "unknown">;
  readonly isEndedInvite: (secret: string) => Effect.Effect<boolean>;
  readonly awaitApproval: (shareId: string, sessionId: string) => Effect.Effect<void>;
  readonly awaitInvalidation: (shareId: string, sessionId: string) => Effect.Effect<void>;
  readonly recordContact: (shareId: string, sessionId: string) => Effect.Effect<void>;
  readonly unlinkFromPeer: (
    shareId: string,
    sessionId: string,
    reason: "unlinked" | "encryption",
  ) => Effect.Effect<void>;
}

export class LinkHost extends Context.Service<LinkHost, LinkHostShape>()("t3/link/LinkHost") {}

export interface MakeLinkHostOptions {
  readonly stateDir: string;
  readonly endpointOrigin: Effect.Effect<string | null>;
  readonly endpointChanges?: Stream.Stream<void>;
  readonly requireGate?: LinkRequireGate;
  readonly sweepInterval?: Duration.Duration;
}

export const makeLinkHost = (
  options: MakeLinkHostOptions,
): Effect.Effect<LinkHostShape, never, Scope.Scope | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = yield* HostProcess.Environment;
    const hostname = yield* HostProcess.Hostname;
    const linkSwitch = yield* Effect.serviceOption(RemoteLinksSwitch);
    const requireGate = options.requireGate ?? alwaysOffLinkRequireGate;

    const statePath = path.join(options.stateDir, LINK_HOST_STATE_FILE);
    const mutex = yield* Semaphore.make(1);
    const pendingPub = yield* PubSub.unbounded<{
      readonly linkId: CommandId;
      readonly matchCode: string;
    }>();
    const endsPub = yield* PubSub.unbounded<LinkHostEndNotice>();
    const stateChangesPub = yield* PubSub.unbounded<void>();
    const sessionEventsPub = yield* PubSub.unbounded<{
      readonly shareId: string;
      readonly sessionId: string;
      readonly event: "approved" | "invalidated";
    }>();

    let healthy = true;
    let saving = false;
    let policyStamp: string | null = null;
    let failedStamp: string | null = null;
    let data: LinkHostState = emptyState;
    /** `data` is ahead of the file, because a save failed. Checks retry after a short pause. */
    let unsaved = false;
    /** The file still lets in a link that has ended. */
    let fileOutlivesLink = false;
    let lastSaveFailureAt: number | null = null;
    /** Ends asked for while the file could not be read; they hold once it is read again. */
    let owedEnds: ReadonlyArray<Effect.Effect<void>> = [];

    const readStamp = fs
      .stat(statePath)
      .pipe(
        Effect.map(
          (info) =>
            `${info.size}:${Option.getOrNull(info.mtime)?.getTime()}:${Option.getOrNull(info.ino)}`,
        ),
      );

    /**
     * The saved state, or the stamp to lock down with: this file's when its content is no use, so
     * only another file is tried again. One that could not be read may be fine a moment later.
     */
    const readState = (stamp: string) =>
      fs.readFileString(statePath).pipe(
        Effect.flatMap((raw) => decodeState(raw).pipe(Effect.orElseSucceed(() => stamp))),
        Effect.orElseSucceed(() => "unreadable"),
      );

    const reconcileReloadedStateLocked = (next: LinkHostState, nextStamp: string) =>
      Effect.gen(function* () {
        const nextById = new Map(next.shares.map((share) => [share.id, share] as const));
        for (const prev of data.shares) {
          if (!prev.device) continue;
          const curr = nextById.get(prev.id);
          if (
            !curr?.device ||
            curr.device.sessionId !== prev.device.sessionId ||
            curr.device.tokenHash !== prev.device.tokenHash ||
            (prev.device.status === "approved" && curr.device.status !== "approved")
          ) {
            yield* PubSub.publish(sessionEventsPub, {
              shareId: prev.id,
              sessionId: prev.device.sessionId,
              event: "invalidated" as const,
            });
          } else if (prev.device.status === "pending" && curr.device.status === "approved") {
            yield* PubSub.publish(sessionEventsPub, {
              shareId: prev.id,
              sessionId: prev.device.sessionId,
              event: "approved" as const,
            });
          }
        }
        data = next;
        policyStamp = nextStamp;
        failedStamp = null;
        healthy = true;
        unsaved = false;
        fileOutlivesLink = false;
        lastSaveFailureAt = null;
        yield* PubSub.publish(stateChangesPub, undefined);
      });

    const lockDownLocked = (stamp: string) =>
      Effect.gen(function* () {
        const wasHealthy = healthy;
        healthy = false;
        failedStamp = stamp;
        if (wasHealthy) {
          for (const share of data.shares) {
            if (share.device) {
              yield* PubSub.publish(sessionEventsPub, {
                shareId: share.id,
                sessionId: share.device.sessionId,
                event: "invalidated" as const,
              });
            }
          }
          yield* PubSub.publish(stateChangesPub, undefined);
        }
      });

    const drainOwedEndsLocked = Effect.gen(function* () {
      if (owedEnds.length === 0) return;
      const owed = owedEnds;
      owedEnds = [];
      for (const end of owed) yield* end;
    }).pipe(Effect.uninterruptible);

    const tryReloadFromDiskLocked = (currentStamp: string) =>
      Effect.gen(function* () {
        const loaded = yield* readState(currentStamp);
        if (typeof loaded !== "string") {
          yield* reconcileReloadedStateLocked(loaded, currentStamp);
          yield* drainOwedEndsLocked;
          return true;
        }
        // A real file was observed on disk; if it vanishes while unreadable, stay fail-closed.
        policyStamp ??= currentStamp;
        yield* lockDownLocked(loaded);
        return false;
      });

    /** The file's stamp now, `null` when absent (`NotFound`), or `"unreadable"` on I/O error. */
    const currentStamp: Effect.Effect<string | null | "unreadable"> = readStamp.pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.orElseSucceed(() => "unreadable" as const),
    );

    const checkFileLocked = Effect.gen(function* () {
      if (saving) return healthy;
      const current = yield* currentStamp;
      if (!healthy) {
        // Recover automatically once the owner restores or repairs a valid link-host.json.
        if (current === "unreadable") return false;
        if (current === null) {
          // It could not be looked for, and no file was ever read: now it is clear there is none.
          if (policyStamp !== null || failedStamp !== "unreadable") return false;
          healthy = true;
          failedStamp = null;
          yield* drainOwedEndsLocked;
          return true;
        }
        if (failedStamp !== null && current === failedStamp) return false;
        // If our in-memory state already ended a link that this exact file still grants,
        // never reload the stale file and resurrect that link; persist the ended state instead.
        if (fileOutlivesLink && policyStamp !== null && current === policyStamp) {
          if ((yield* writeState) !== "saved") return false;
          healthy = true;
          failedStamp = null;
          yield* drainOwedEndsLocked;
          return true;
        }
        return yield* tryReloadFromDiskLocked(current);
      }
      if (policyStamp === null) {
        if (current === null) return true;
        if (current === "unreadable") {
          yield* lockDownLocked("unreadable");
          return false;
        }
        return yield* tryReloadFromDiskLocked(current);
      }
      if (current === null) {
        yield* lockDownLocked("missing");
        return false;
      }
      if (current === "unreadable") {
        yield* lockDownLocked("unreadable");
        return false;
      }
      if (current !== policyStamp) {
        return yield* tryReloadFromDiskLocked(current);
      }
      return true;
    });

    const linksOn: Effect.Effect<boolean> = Option.isSome(linkSwitch)
      ? linkSwitch.value.enabled
      : Effect.succeed(false);

    const linksAllowed: Effect.Effect<boolean> = Effect.map(
      requireGate.requireState,
      (state) => !isRequireBlocked(state),
    );

    const writeState: Effect.Effect<"saved" | "disk-full" | "failed"> = Effect.gen(function* () {
      saving = true;
      yield* fs.makeDirectory(options.stateDir, { recursive: true }).pipe(Effect.ignore);
      const tmp = `${statePath}.${randomBase64Url(8)}.tmp`;
      const payload = encodeState(data);
      yield* fs.writeFileString(tmp, payload, { mode: 0o600 }).pipe(
        Effect.andThen(fs.chmod(tmp, 0o600).pipe(Effect.ignore)),
        Effect.andThen(fs.rename(tmp, statePath)),
        // A failed save must not leave a copy of the link state behind.
        Effect.onError(() => fs.remove(tmp, { force: true }).pipe(Effect.ignore)),
      );
      policyStamp = yield* readStamp;
      unsaved = false;
      fileOutlivesLink = false;
      lastSaveFailureAt = null;
      return "saved" as const;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.succeed(isDiskFullError(cause) ? ("disk-full" as const) : ("failed" as const)),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          saving = false;
        }),
      ),
    );

    /**
     * Saves `data`; false when the disk didn't take it (full, read-only, EMFILE). `data` stays the
     * truth then. Pass `endsAccess` when the file would still let in what just ended: on a full
     * disk only, that file is removed (which needs no room) so a restart before the next save lets
     * nobody in; for any other write error the file stays so other links are not lost.
     */
    const saveState = Effect.fnUntraced(function* (endsAccess: boolean) {
      if (!healthy) return false;
      fileOutlivesLink ||= endsAccess;
      const first = yield* writeState;
      if (first === "saved") return true;
      unsaved = true;
      lastSaveFailureAt = yield* Clock.currentTimeMillis;
      if (!fileOutlivesLink || first !== "disk-full") return false;
      const removed = yield* fs.remove(statePath, { force: true }).pipe(Effect.option);
      if (Option.isNone(removed)) return false;
      policyStamp = null;
      fileOutlivesLink = false;
      // The old file's own room is often enough, and keeps the other links over a restart.
      if ((yield* writeState) === "saved") return true;
      lastSaveFailureAt = yield* Clock.currentTimeMillis;
      return false;
    }, Effect.uninterruptible);

    const checkHealthyLocked = Effect.gen(function* () {
      if (!(yield* checkFileLocked)) return false;
      if (unsaved) {
        const nowMs = yield* Clock.currentTimeMillis;
        if (lastSaveFailureAt === null || nowMs - lastSaveFailureAt >= LINK_HOST_SAVE_RETRY_MS) {
          yield* saveState(false);
        }
      }
      return true;
    });

    // Load persisted state; a corrupt/unreadable file locks down fail-closed until repaired.
    // Not knowing counts as unreadable: nothing reads or overwrites saved links until stat works.
    const bootStamp = yield* currentStamp;
    if (bootStamp === "unreadable") {
      healthy = false;
      failedStamp = "unreadable";
    } else if (bootStamp !== null) {
      const loaded = yield* readState(bootStamp);
      if (typeof loaded !== "string") {
        data = loaded;
        policyStamp = bootStamp;
      } else {
        // A real file was already there; deleting it while unreadable must stay fail-closed.
        policyStamp = bootStamp;
        healthy = false;
        failedStamp = loaded;
      }
    }

    const pruneEnded = (nowMs: number) => {
      const cutoff = nowMs - LINK_HOST_ENDED_RETENTION_MS;
      const nextEnded = data.ended.filter((entry) => entry.endedAt > cutoff);
      if (nextEnded.length !== data.ended.length) {
        data = { ...data, ended: nextEnded };
        return true;
      }
      return false;
    };

    const endShareLocked = (
      share: LinkHostShare,
      reason: LinkHostEndReason,
      nowMs: number,
      opts: { readonly recordEnded: boolean; readonly unlinkLocally: boolean },
    ) =>
      Effect.gen(function* () {
        data = {
          ...data,
          shares: data.shares.filter((entry) => entry.id !== share.id),
          ended: opts.recordEnded
            ? [
                ...data.ended.filter((entry) => entry.id !== share.id),
                {
                  id: share.id,
                  endedAt: nowMs,
                  ...(share.inviteHash !== undefined ? { inviteHash: share.inviteHash } : {}),
                  ...(share.device?.tokenHash !== undefined
                    ? { tokenHash: share.device.tokenHash }
                    : {}),
                },
              ].slice(-LINK_HOST_MAX_ENDED)
            : data.ended.filter((entry) => entry.id !== share.id),
        };
        pruneEnded(nowMs);
        // A share that ran out is refused by its own date, also from an older file.
        yield* saveState(share.expiresAt > nowMs);
        if (share.device) {
          yield* PubSub.publish(sessionEventsPub, {
            shareId: share.id,
            sessionId: share.device.sessionId,
            event: "invalidated" as const,
          });
        }
        yield* PubSub.publish(endsPub, {
          shareId: share.id,
          threadId: share.threadId as ThreadId,
          reason,
          unlinkLocally: opts.unlinkLocally,
        });
        yield* PubSub.publish(stateChangesPub, undefined);
      }).pipe(Effect.uninterruptible);

    /** The owner ends one share. */
    const endByOwnerLocked = (linkId: string, reason: "declined" | "unlinked") =>
      Effect.gen(function* () {
        const share = data.shares.find((entry) => entry.id === linkId);
        if (!share) return;
        yield* endShareLocked(
          share,
          share.device ? reason : "unlinked",
          yield* Clock.currentTimeMillis,
          { recordEnded: true, unlinkLocally: false },
        );
      });

    const endAllLocked = (
      reason: LinkHostEndReason,
      opts: { readonly recordEnded: boolean; readonly clearEndedHistory?: boolean },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!healthy) owedEnds = [...owedEnds, endAllLocked(reason, opts)];
        const nowMs = yield* Clock.currentTimeMillis;
        const shares = [...data.shares];
        if (shares.length === 0 && (!opts.clearEndedHistory || data.ended.length === 0)) return;
        for (const share of shares) {
          yield* endShareLocked(share, reason, nowMs, {
            recordEnded: opts.recordEnded,
            unlinkLocally: reason !== "unlinked",
          });
        }
        if (opts.clearEndedHistory && data.ended.length > 0) {
          data = { ...data, ended: [] };
          yield* saveState(false);
        }
      });

    const sweepExpiredLocked = Effect.gen(function* () {
      if (!(yield* checkHealthyLocked)) return;
      const nowMs = yield* Clock.currentTimeMillis;
      let changed = pruneEnded(nowMs);
      const expired = data.shares.filter((share) => share.expiresAt <= nowMs);
      for (const share of expired) {
        const reason: ThreadLinkRemoteEndedReason =
          share.device?.status === "approved" ? "silent" : "expired";
        yield* endShareLocked(share, reason, nowMs, {
          recordEnded: true,
          unlinkLocally: true,
        });
        changed = false; // endShareLocked already saved
      }
      if (changed) yield* saveState(false);
    });

    // Startup enforcement: switch off or required encryption ends all live shares immediately.
    const initialSwitch = Option.isSome(linkSwitch) ? yield* linkSwitch.value.state : "off";
    const initialRequire = yield* requireGate.requireState;
    if (initialSwitch === "off") {
      yield* mutex.withPermit(
        endAllLocked("unlinked", { recordEnded: false, clearEndedHistory: true }),
      );
    } else if (isRequireBlocked(initialRequire)) {
      yield* mutex.withPermit(endAllLocked("encryption", { recordEnded: true }));
    } else {
      yield* mutex.withPermit(sweepExpiredLocked);
    }

    // Watch switch changes: switching off ends all shares & wipes ended history (404 when off).
    if (Option.isSome(linkSwitch)) {
      yield* linkSwitch.value.changes.pipe(
        Stream.runForEach((state) =>
          state === "off"
            ? mutex.withPermit(
                endAllLocked("unlinked", { recordEnded: false, clearEndedHistory: true }),
              )
            : Effect.void,
        ),
        Effect.catchCause(() => Effect.void),
        Effect.forkIn(scope),
      );
    }

    // Watch required-encryption gate: requiring encryption immediately ends all live links.
    yield* requireGate.changes.pipe(
      Stream.runForEach((state) =>
        isRequireBlocked(state)
          ? mutex.withPermit(endAllLocked("encryption", { recordEnded: true }))
          : Effect.void,
      ),
      Effect.catchCause(() => Effect.void),
      Effect.forkIn(scope),
    );

    // Periodic expiry sweep (24h invites/pending, 30d silent approved links).
    yield* mutex.withPermit(sweepExpiredLocked).pipe(
      Effect.repeat(Schedule.spaced(options.sweepInterval ?? Duration.minutes(1))),
      Effect.catchCause(() => Effect.void),
      Effect.forkIn(scope),
    );

    const resolveEndpointOrigin = options.endpointOrigin.pipe(
      Effect.map(normalizeLinkHostOrigin),
      Effect.orElseSucceed(() => null),
    );

    const noGuestAddressError = new ThreadLinkError({
      message: "Sign in to T3 Connect to create link invites.",
      reason: "no-guest-address",
    });
    const encryptionRequiredError = new ThreadLinkError({
      message: "Remote links are unavailable while end-to-end encryption is required.",
      reason: "encryption-required",
    });
    const unavailableError = new ThreadLinkError({
      message: "Links with other computers are unavailable right now.",
    });
    const stateUnreadableError = new ThreadLinkError({
      message:
        "Link host state file is unreadable or corrupt. Restore or repair link-host.json to recover.",
    });
    const notEndedError = new ThreadLinkError({
      message:
        "This computer can’t read its saved links right now (link-host.json), so nobody can connect. Try again in a moment to be sure this one is over.",
    });
    const notSavedError = new ThreadLinkError({
      message: "This link couldn’t be saved. Check that this computer’s disk isn’t full.",
    });
    const changedError = new ThreadLinkError({ message: "This link has changed." });

    const seam: RemoteLinkHostSeam = {
      checkIncomingInvite: (url) =>
        mutex.withPermit(
          Effect.gen(function* () {
            if (!(yield* checkHealthyLocked)) return;
            const parsed = parseLinkInviteUrl(url);
            if (!parsed) return;
            const digest = sha256Hex(parsed.secret);
            const isOurs = data.shares.some(
              (share) =>
                share.inviteHash !== undefined && constantTimeHexEqual(share.inviteHash, digest),
            );
            if (isOurs) {
              return yield* new ThreadLinkError({
                message: "Paste this invite on another computer.",
              });
            }
          }),
        ),
      createInvite: ({ threadId, audience }) =>
        mutex.withPermit(
          Effect.gen(function* () {
            if (!(yield* checkHealthyLocked)) return yield* stateUnreadableError;
            if (!(yield* linksOn)) return yield* unavailableError;
            if (!(yield* linksAllowed)) return yield* encryptionRequiredError;
            yield* sweepExpiredLocked;
            const origin = yield* resolveEndpointOrigin;
            if (!origin) return yield* noGuestAddressError;
            if (!(yield* checkHealthyLocked)) return yield* stateUnreadableError;
            if (data.shares.length >= LINK_HOST_MAX_LIVE_SHARES) {
              return yield* new ThreadLinkError({
                message: "Too many active link invites or links on this computer.",
                reason: "link-limit",
              });
            }
            const nowMs = yield* Clock.currentTimeMillis;
            const shareId = NodeCrypto.randomUUID();
            const secret = randomBase64Url(24);
            const inviteHash = sha256Hex(secret);
            const expiresAt = nowMs + LINK_HOST_INVITE_TTL_MS;
            const share: LinkHostShare = {
              id: shareId,
              threadId,
              audience,
              createdAt: nowMs,
              expiresAt,
              inviteHash,
            };
            const before = data;
            const wasUnsaved = unsaved;
            const prevFailureAt = lastSaveFailureAt;
            data = { ...data, shares: [...data.shares, share] };
            if (!(yield* saveState(false))) {
              data = before;
              unsaved = wasUnsaved;
              lastSaveFailureAt = prevFailureAt;
              return yield* notSavedError;
            }
            yield* PubSub.publish(stateChangesPub, undefined);
            return {
              shareId,
              inviteUrl: `${origin}/link#v=1&s=${encodeURIComponent(secret)}`,
              inviteExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
            };
          }),
        ),
      revokeInvite: ({ linkId }) =>
        mutex.withPermit(
          Effect.gen(function* () {
            const end = endByOwnerLocked(linkId, "unlinked");
            if (yield* checkHealthyLocked) return yield* end;
            owedEnds = [...owedEnds, end];
            return yield* notEndedError;
          }),
        ),
      approve: ({ linkId }) =>
        mutex.withPermit(
          Effect.gen(function* () {
            if (!(yield* checkHealthyLocked)) return yield* stateUnreadableError;
            if (!(yield* linksOn)) return yield* unavailableError;
            if (!(yield* linksAllowed)) return yield* encryptionRequiredError;
            yield* sweepExpiredLocked;
            const share = data.shares.find((entry) => entry.id === linkId);
            if (!share || !share.device || share.device.status !== "pending") {
              return yield* changedError;
            }
            const nowMs = yield* Clock.currentTimeMillis;
            const sessionId = share.device.sessionId;
            const before = data;
            const wasUnsaved = unsaved;
            const prevFailureAt = lastSaveFailureAt;
            data = {
              ...data,
              shares: data.shares.map((entry) =>
                entry.id === share.id && entry.device
                  ? {
                      ...entry,
                      expiresAt: nowMs + LINK_LIMITS.credentialIdleMs,
                      device: {
                        ...entry.device,
                        status: "approved" as const,
                        lastSeenAt: nowMs,
                      },
                    }
                  : entry,
              ),
            };
            if (!(yield* saveState(false))) {
              data = before;
              unsaved = wasUnsaved;
              lastSaveFailureAt = prevFailureAt;
              return yield* notSavedError;
            }
            yield* PubSub.publish(sessionEventsPub, {
              shareId: share.id,
              sessionId,
              event: "approved" as const,
            });
            yield* PubSub.publish(stateChangesPub, undefined);
          }),
        ),
      decline: ({ linkId }) =>
        mutex.withPermit(
          Effect.gen(function* () {
            const end = endByOwnerLocked(linkId, "declined");
            if (yield* checkHealthyLocked) return yield* end;
            owedEnds = [...owedEnds, end];
            return yield* notEndedError;
          }),
        ),
      end: ({ linkId, reason }) =>
        reason === "encryption"
          ? Effect.void
          : mutex.withPermit(
              Effect.gen(function* () {
                const end = endByOwnerLocked(linkId, "unlinked");
                if (yield* checkHealthyLocked) return yield* end;
                owedEnds = [...owedEnds, end];
              }),
            ),
    };

    const redeemInvite: LinkHostShape["redeemInvite"] = (secret) =>
      mutex.withPermit(
        Effect.gen(function* () {
          if (!(yield* checkHealthyLocked) || !(yield* linksOn)) {
            return yield* new LinkHostRedeemError({ reason: "off" });
          }
          if (!(yield* linksAllowed)) {
            return yield* new LinkHostRedeemError({ reason: "encryption-required" });
          }
          if (!LINK_HOST_SECRET_RE.test(secret)) {
            return yield* new LinkHostRedeemError({ reason: "invalid" });
          }
          yield* sweepExpiredLocked;
          const nowMs = yield* Clock.currentTimeMillis;
          const digest = sha256Hex(secret);
          const share = data.shares.find(
            (entry) =>
              entry.inviteHash !== undefined &&
              entry.device === undefined &&
              entry.expiresAt > nowMs &&
              constantTimeHexEqual(entry.inviteHash, digest),
          );
          if (!share) {
            const wasEnded = data.ended.some(
              (entry) =>
                entry.endedAt > nowMs - LINK_HOST_ENDED_RETENTION_MS &&
                entry.inviteHash !== undefined &&
                constantTimeHexEqual(entry.inviteHash, digest),
            );
            return yield* new LinkHostRedeemError({ reason: wasEnded ? "ended" : "invalid" });
          }
          const sessionId = NodeCrypto.randomUUID();
          const accessToken = `${LINK_BEARER_PREFIX}${randomBase64Url(32)}`;
          const tokenHash = sha256Hex(accessToken);
          const matchCode = String(NodeCrypto.randomInt(0, 10_000)).padStart(4, "0");
          // Consume the one-time invite secret immediately and create the pending device.
          const before = data;
          const wasUnsaved = unsaved;
          const prevFailureAt = lastSaveFailureAt;
          data = {
            ...data,
            shares: data.shares.map((entry) => {
              if (entry.id !== share.id) return entry;
              const { inviteHash: _consumed, ...rest } = entry;
              return {
                ...rest,
                device: {
                  sessionId,
                  tokenHash,
                  matchCode,
                  status: "pending" as const,
                  createdAt: nowMs,
                  lastSeenAt: nowMs,
                },
              };
            }),
          };
          if (!(yield* saveState(false))) {
            data = before;
            unsaved = wasUnsaved;
            lastSaveFailureAt = prevFailureAt;
            return yield* new LinkHostRedeemError({ reason: "invalid" });
          }
          yield* PubSub.publish(pendingPub, {
            linkId: CommandId.make(share.id),
            matchCode,
          });
          yield* PubSub.publish(stateChangesPub, undefined);
          return {
            access_token: accessToken,
            issued_token_type: AuthAccessTokenType,
            token_type: "Bearer" as const,
            expires_in: Math.floor(LINK_LIMITS.credentialIdleMs / 1_000),
            scope: AuthOrchestrationReadScope,
            match_code: matchCode,
          };
        }),
      );

    const authorizeSocket: LinkHostShape["authorizeSocket"] = (bearerToken) =>
      mutex.withPermit(
        Effect.gen(function* () {
          if (!(yield* checkHealthyLocked) || !(yield* linksOn) || !(yield* linksAllowed))
            return "unknown" as const;
          if (!bearerToken.startsWith(LINK_BEARER_PREFIX) || !LINK_HOST_SECRET_RE.test(bearerToken))
            return "unknown" as const;
          yield* sweepExpiredLocked;
          const nowMs = yield* Clock.currentTimeMillis;
          const digest = sha256Hex(bearerToken);
          const share = data.shares.find(
            (entry) =>
              entry.device !== undefined &&
              entry.expiresAt > nowMs &&
              entry.device.lastSeenAt + LINK_LIMITS.credentialIdleMs > nowMs &&
              constantTimeHexEqual(entry.device.tokenHash, digest),
          );
          if (share?.device) {
            return {
              shareId: share.id,
              sessionId: share.device.sessionId,
              matchCode: share.device.matchCode,
              approved: share.device.status === "approved",
            };
          }
          const wasEnded = data.ended.some(
            (entry) =>
              entry.endedAt > nowMs - LINK_HOST_ENDED_RETENTION_MS &&
              entry.tokenHash !== undefined &&
              constantTimeHexEqual(entry.tokenHash, digest),
          );
          return wasEnded ? ("ended" as const) : ("unknown" as const);
        }),
      );

    const isEndedInvite: LinkHostShape["isEndedInvite"] = (secret) =>
      mutex.withPermit(
        Effect.gen(function* () {
          if (!(yield* checkHealthyLocked) || !(yield* linksOn)) return false;
          if (!LINK_HOST_SECRET_RE.test(secret)) return false;
          const nowMs = yield* Clock.currentTimeMillis;
          const digest = sha256Hex(secret);
          return data.ended.some(
            (entry) =>
              entry.endedAt > nowMs - LINK_HOST_ENDED_RETENTION_MS &&
              entry.inviteHash !== undefined &&
              constantTimeHexEqual(entry.inviteHash, digest),
          );
        }),
      );

    const awaitSessionEvent = (
      shareId: string,
      sessionId: string,
      target: "approved" | "invalidated",
    ): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(sessionEventsPub);
          const alreadyMet = () => {
            if (!healthy) return target === "invalidated";
            const share = data.shares.find((entry) => entry.id === shareId);
            if (target === "approved") {
              return share?.device?.sessionId === sessionId && share.device.status === "approved";
            }
            return share === undefined || share.device?.sessionId !== sessionId;
          };
          if (alreadyMet()) return;
          while (true) {
            const next = yield* PubSub.take(subscription);
            if (next.shareId === shareId && next.sessionId === sessionId && next.event === target) {
              return;
            }
            if (alreadyMet()) return;
          }
        }),
      );

    const recordContact: LinkHostShape["recordContact"] = (shareId, sessionId) =>
      mutex.withPermit(
        Effect.gen(function* () {
          if (!(yield* checkHealthyLocked) || !(yield* linksOn)) return;
          const share = data.shares.find((entry) => entry.id === shareId);
          if (!share?.device || share.device.sessionId !== sessionId) return;
          if (share.device.status !== "approved") return;
          const nowMs = yield* Clock.currentTimeMillis;
          if (nowMs - share.device.lastSeenAt < LINK_HOST_CONTACT_THROTTLE_MS) return;
          data = {
            ...data,
            shares: data.shares.map((entry) =>
              entry.id === shareId && entry.device
                ? {
                    ...entry,
                    expiresAt: nowMs + LINK_LIMITS.credentialIdleMs,
                    device: { ...entry.device, lastSeenAt: nowMs },
                  }
                : entry,
            ),
          };
          yield* saveState(false);
        }),
      );

    const unlinkFromPeer: LinkHostShape["unlinkFromPeer"] = (shareId, sessionId, reason) =>
      mutex.withPermit(
        Effect.gen(function* () {
          if (!(yield* checkHealthyLocked)) return;
          const share = data.shares.find((entry) => entry.id === shareId);
          if (!share || share.device?.sessionId !== sessionId) return;
          const nowMs = yield* Clock.currentTimeMillis;
          yield* endShareLocked(
            share,
            reason === "encryption" ? "peer-encryption" : "peer-unlinked",
            nowMs,
            { recordEnded: true, unlinkLocally: false },
          );
        }),
      );

    const redactorFn = makeLinkHostRedactor({
      ...(env.HOME ? { homeDir: env.HOME } : {}),
      identifiers: [env.USER, env.LOGNAME, env.COMPUTERNAME, hostname].filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      ),
    });

    const invitesReady = mutex.withPermit(
      Effect.gen(function* () {
        if (!(yield* checkHealthyLocked)) return false;
        return (yield* resolveEndpointOrigin) !== null;
      }),
    );

    const endpointHost = resolveEndpointOrigin.pipe(
      Effect.map((origin) => (origin === null ? null : new URL(origin).hostname.toLowerCase())),
    );

    const anyLiveLink = mutex.withPermit(
      Effect.gen(function* () {
        if (!(yield* checkHealthyLocked) || !(yield* linksOn) || !(yield* linksAllowed))
          return false;
        yield* sweepExpiredLocked;
        const nowMs = yield* Clock.currentTimeMillis;
        return data.shares.some((share) => share.expiresAt > nowMs);
      }),
    );

    const ownsLink = (linkId: string) =>
      Effect.sync(
        () =>
          data.shares.some((share) => share.id === linkId) ||
          data.ended.some((entry) => entry.id === linkId),
      );

    const linkEndsInternal = Stream.fromPubSub(endsPub);
    const linkEnds = linkEndsInternal.pipe(
      Stream.filter(
        (ended): ended is LinkHostEndNotice & { readonly reason: ThreadLinkRemoteEndedReason } =>
          ended.reason !== "unlinked" &&
          ended.reason !== "peer-unlinked" &&
          ended.reason !== "peer-encryption",
      ),
      Stream.map((ended) => ({
        linkId: CommandId.make(ended.shareId),
        reason: ended.reason,
      })),
    );

    return {
      seam,
      redactor: Effect.succeed(redactorFn),
      pendingRequests: Stream.fromPubSub(pendingPub),
      linkEnds,
      linkEndsInternal,
      invitesReady,
      inviteChanges: Stream.merge(
        Stream.fromPubSub(stateChangesPub),
        options.endpointChanges ?? Stream.empty,
      ),
      ownsLink,
      anyLiveLink,
      endpointHost,
      redeemInvite,
      authorizeSocket,
      isEndedInvite,
      awaitApproval: (shareId, sessionId) => awaitSessionEvent(shareId, sessionId, "approved"),
      awaitInvalidation: (shareId, sessionId) =>
        awaitSessionEvent(shareId, sessionId, "invalidated"),
      recordContact,
      unlinkFromPeer,
    };
  });

/**
 * Production layer for the T3 Connect-backed standalone Link host.
 * Reads the managed endpoint origin from `ServerSecretStore` (`readManagedEndpointBaseUrl`).
 */
export const layer = Layer.effect(
  LinkHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const e2e = yield* Effect.serviceOption(E2eDeviceStore.E2eDeviceStore);
    const managedRuntime = yield* Effect.serviceOption(
      ManagedEndpointRuntime.CloudManagedEndpointRuntime,
    );
    const requireGate = Option.isSome(e2e)
      ? linkRequireGateFromE2eStore(e2e.value)
      : alwaysOffLinkRequireGate;
    return yield* makeLinkHost({
      stateDir: config.stateDir,
      endpointOrigin: readManagedEndpointBaseUrl.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      ),
      ...(Option.isSome(managedRuntime)
        ? { endpointChanges: managedRuntime.value.tunnelConnected }
        : {}),
      requireGate,
    });
  }),
);
