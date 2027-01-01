import {
  LINK_BUILD_CAPABILITIES,
  LINK_CAPABILITIES,
  LINK_LIMITS,
  LINK_PROTOCOL_NAME,
  LINK_PROTOCOL_VERSIONS,
  type LinkFactsFrame,
  type LinkFileFrame,
  type LinkFileListArgs,
  type LinkFileReadArgs,
  type LinkFileSearchArgs,
  type LinkFileWriteArgs,
  LinkFrame as LinkFrameSchema,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import { parseLinkInviteUrlEffect, type InvalidLinkInviteError } from "./inviteUrl.ts";
import { RemoteLinksSwitch, type RemoteLinksState } from "./RemoteLinksSwitch.ts";
import type {
  LinkDialError,
  LinkDialerTransport,
  LinkRedeemResult,
  LinkWireSocket,
} from "./LinkDialerTransport.ts";
import {
  appendSeenMessageId,
  compactEndedLink,
  ENDED_LINK_RETENTION_MS,
  emptyLinkCounters,
  enqueueOutboxEntry,
  linkCredentialSecretName,
  makeLinkRemoteStore,
  pruneExpiredOutbox,
  type LinkEndedReason,
  type LinkInbox,
  type LinkRemoteStoreError,
  type OutboxEntry,
  type StoredRemoteLink,
} from "./LinkRemoteStore.ts";
import {
  LinkSocketRegistry,
  runLinkSocketSession,
  type LinkAckStatus,
  type LinkFileResponsePayload,
  type LinkMessageDisposition,
  type LinkMsgFrame,
  type LinkRefusedReason,
  type LinkSocketSessionHandle,
} from "./LinkSocketSession.ts";

const encodeFileFrame = Schema.encodeEffect(Schema.fromJsonString(LinkFrameSchema));

export type LinkRequireState = "on" | "off" | "locked";

export interface LinkRequireGate {
  readonly requireState: Effect.Effect<LinkRequireState>;
  readonly changes: Stream.Stream<LinkRequireState>;
}

/** Public builds without E2E encryption use this always-off gate. */
export const alwaysOffLinkRequireGate: LinkRequireGate = {
  requireState: Effect.succeed("off"),
  changes: Stream.empty,
};

/** Owner build gate backed directly by `E2eDeviceStore` (§11). */
export const linkRequireGateFromE2eStore = (
  store: E2eDeviceStore.E2eDeviceStore["Service"],
): LinkRequireGate => ({
  requireState: store.requireState,
  changes: store.changes.pipe(Stream.mapEffect(() => store.requireState)),
});

export class LinkRuntimeError extends Schema.TaggedError<LinkRuntimeError>()("LinkRuntimeError", {
  reason: Schema.Literals([
    "encryption-required",
    "link-not-found",
    "link-ended",
    "invalid-message",
    "outbox-full",
    "store-error",
  ]),
  message: Schema.String,
}) {}

/** The host share's revocation reason for a terminal frame or incompatible peer. */
export function peerShareEndReason(reason: LinkEndedReason | undefined) {
  switch (reason) {
    case "remote-encryption-required":
      return "encryption";
    case "remote-unlinked":
    case "remote-declined":
    case "remote-ended":
    case "version-mismatch":
      return "unlinked";
    default:
      return undefined;
  }
}

/** Named seam for slice L5 (orchestration delivery, held cards, facts updates, lifecycle rows). */
export interface LinkMessageSeam {
  readonly onMessage: (
    linkId: string,
    frame: LinkMsgFrame,
  ) => Effect.Effect<LinkMessageDisposition>;
  readonly onMessageAck?: (
    linkId: string,
    messageId: string,
    status: LinkAckStatus,
  ) => Effect.Effect<void>;
  readonly onMessageRefused?: (
    linkId: string,
    messageId: string | undefined,
    reason: LinkRefusedReason,
  ) => Effect.Effect<void>;
  readonly onOutboxDropped?: (
    linkId: string,
    droppedCount: number,
    reason: "expired" | "ended",
  ) => Effect.Effect<void>;
  readonly onFacts?: (
    linkId: string,
    facts: LinkFactsFrame,
    phase: "pending" | "active",
  ) => Effect.Effect<void>;
  readonly onLinkStateChanged?: (linkId: string, snapshot: StoredRemoteLink) => Effect.Effect<void>;
  readonly onLinkEnded?: (linkId: string, reason: LinkEndedReason) => Effect.Effect<void>;
}

/** Named seam for slice L7a (strict folder file operations). */
export interface LinkFileSeam {
  readonly onFileRequest: (
    linkId: string,
    frame: LinkFileFrame,
  ) => Effect.Effect<LinkFileResponsePayload>;
}

export const LINK_RECONNECT_INITIAL_MS = 1_000;
export const LINK_RECONNECT_MAX_MS = 5 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
/** A computer gone for less than a day mostly sleeps or restarts: ask at least once a minute. */
const RECONNECT_RECENT_MAX_MS = MINUTE_MS;
/** A connection that held this long starts the waits over once it drops. */
const RECONNECT_RESET_AFTER_MS = 30_000;
/** The wait left once somebody here uses an offline link. */
const RECONNECT_WANTED_MS = 1_000;
const ACTIVITY_STORE_MS = MINUTE_MS;
/** Facts on one socket at least this far apart: the peer's interval plus a margin (M3). */
const FACTS_GAP_MS = LINK_LIMITS.factsIntervalMs + 250;
/**
 * Outbox messages flushed per 1 s window on reconnect: stays well under the peer's
 * `LINK_LIMITS.framesPerSecond` (20/s) alongside handshake, facts, ack, and file frames.
 */
const OUTBOX_FLUSH_BATCH_SIZE = 10;
const OUTBOX_FLUSH_WINDOW_MS = 1_050;
/**
 * How long messages wait once the peer takes no more for now: its 30 per 10 minutes or 300 a day
 * are used up, or 50 already wait for its owner. It does not count the ones it refuses.
 */
export const OUTBOX_RETRY_MS = 2 * MINUTE_MS;
const EARLY_FACTS_CAP = 256;
const MAX_CREDENTIAL_BYTES = 16 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** Jittered exponential backoff from 1 s to a minute, and to 5 min after a day offline (§6.8). */
export const computeReconnectDelayMs = (
  attempt: number,
  randomUnit: number,
  offlineMs = Number.POSITIVE_INFINITY,
): number => {
  const base = Math.min(
    offlineMs < DAY_MS ? RECONNECT_RECENT_MAX_MS : LINK_RECONNECT_MAX_MS,
    LINK_RECONNECT_INITIAL_MS * 2 ** Math.max(0, attempt),
  );
  const clamped = Math.min(1, Math.max(0, randomUnit));
  return Math.round(base * (0.75 + clamped * 0.25));
};

export interface LinkRuntimeOptions {
  readonly stateDir: string;
  readonly build?: string;
  readonly transport: LinkDialerTransport;
  readonly requireGate?: LinkRequireGate;
  readonly messageSeam: LinkMessageSeam;
  readonly fileSeam?: LinkFileSeam;
  readonly counterFlushIntervalMs?: number;
  /** Optional idle keepalive ping interval; when set (> 0), detects and closes half-open sockets. */
  readonly keepaliveIntervalMs?: number;
  /** Time to wait for a peer response to a keepalive ping before closing (default 10 s). */
  readonly keepaliveTimeoutMs?: number;
  readonly waitBeforeReconnect?: (
    linkId: string,
    attempt: number,
    delayMs: number,
  ) => Effect.Effect<void>;
}

export type LinkFileRequestInput =
  | { readonly op: "list"; readonly args: LinkFileListArgs }
  | { readonly op: "read"; readonly args: LinkFileReadArgs }
  | { readonly op: "search"; readonly args: LinkFileSearchArgs }
  | { readonly op: "write"; readonly args: LinkFileWriteArgs };

export interface LinkRuntimeService {
  readonly stateDir: string;
  /**
   * The network half of `acceptInvite`, which can take long: nothing is stored until the answered
   * function is called, and that one waits on no other computer.
   */
  readonly redeemInvite: (
    inviteUrl: string,
  ) => Effect.Effect<
    (input: {
      readonly linkId: string;
      readonly localFacts: LinkFactsFrame;
    }) => Effect.Effect<StoredRemoteLink, LinkRuntimeError | LinkRemoteStoreError>,
    InvalidLinkInviteError | LinkDialError | LinkRuntimeError
  >;
  readonly acceptInvite: (input: {
    readonly linkId: string;
    readonly inviteUrl: string;
    readonly localFacts: LinkFactsFrame;
  }) => Effect.Effect<
    StoredRemoteLink,
    InvalidLinkInviteError | LinkDialError | LinkRuntimeError | LinkRemoteStoreError
  >;
  /** `id` is the sender's stable frame id (L5 derives it from the tool call); a repeat is not queued twice. */
  readonly sendMessage: (
    linkId: string,
    text: string,
    id?: string,
  ) => Effect.Effect<
    { readonly id: string; readonly delivery: "sent" | "queued" },
    LinkRuntimeError | LinkRemoteStoreError
  >;
  readonly sendFacts: (
    linkId: string,
    facts: LinkFactsFrame,
  ) => Effect.Effect<void, LinkRuntimeError | LinkRemoteStoreError>;
  readonly sendFileRequest: (
    linkId: string,
    request: LinkFileRequestInput,
  ) => Effect.Effect<LinkFileResponsePayload>;
  readonly unlink: (
    linkId: string,
    reason?: string,
  ) => Effect.Effect<void, LinkRuntimeError | LinkRemoteStoreError>;
  readonly getLink: (
    linkId: string,
  ) => Effect.Effect<StoredRemoteLink | undefined, LinkRemoteStoreError>;
  /**
   * Ends a link whose chat link is gone (found at start-up after a crash): told to the other side
   * when the socket is open, otherwise ended here at once with its credential deleted.
   */
  readonly endOrphan: (linkId: string) => Effect.Effect<void>;
  /** Every link `link-remote.json` holds, ended ones included. */
  readonly listLinks: Effect.Effect<ReadonlyArray<StoredRemoteLink>, LinkRemoteStoreError>;
  readonly isConnected: (linkId: string) => Effect.Effect<boolean>;
  /** Named seam for slice L3 (host side attaches an authenticated WebSocket for a link). */
  readonly attachHostSocket: (input: {
    readonly linkId: string;
    readonly socket: LinkWireSocket;
    readonly initialState: "pending" | "active";
    readonly matchCode?: string;
    readonly localFacts?: LinkFactsFrame;
    /** The pending device's approval-card facts, once, after the session's rate rules. */
    readonly onPendingFacts?: (facts: LinkFactsFrame) => Effect.Effect<void>;
    /** Runs when the link ends, after it is recorded ended and before its socket closes. */
    readonly onEnded?: (reason: LinkEndedReason) => Effect.Effect<void>;
  }) => Effect.Effect<void, LinkRemoteStoreError>;
  /** Named seam for slice L3 (host notifies the socket protocol that a pending link was approved). */
  readonly notifyHostApproved: (linkId: string) => Effect.Effect<void, LinkRemoteStoreError>;
  readonly flushStore: Effect.Effect<void, LinkRemoteStoreError>;
  /** L5's held messages and counters for a link; written without a state notification. */
  readonly getInbox: (linkId: string) => Effect.Effect<LinkInbox | undefined, LinkRemoteStoreError>;
  readonly setInbox: (
    linkId: string,
    inbox: LinkInbox | undefined,
  ) => Effect.Effect<void, LinkRemoteStoreError>;
}

/**
 * The host accepts link sockets when the remote link service provides this runtime.
 */
export class LinkRuntime extends Context.Service<LinkRuntime, LinkRuntimeService>()(
  "t3/link/LinkRuntime",
) {}

const isRequireBlocked = (state: LinkRequireState) => state === "on" || state === "locked";

const pruneTs = (list: ReadonlyArray<number>, nowMs: number, windowMs: number) =>
  list.filter((ts) => nowMs - ts < windowMs);

/**
 * Dialer + bidirectional link socket runtime for slice L4 (§6.5-6.9, §7, §10, §11).
 */
export const makeLinkRuntime = (
  options: LinkRuntimeOptions,
): Effect.Effect<
  LinkRuntimeService,
  LinkRemoteStoreError,
  | Scope.Scope
  | ServerSecretStore.ServerSecretStore
  | FileSystem.FileSystem
  | Path.Path
  | Crypto.Crypto
> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const crypto = yield* Crypto.Crypto;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const requireGate = options.requireGate ?? alwaysOffLinkRequireGate;
    /**
     * The owner's switch, read here at every entry (start-up, each dial attempt, each socket and
     * call): while not on this runtime loads no credential and opens no connection. Built without
     * the switch links are off. Only a read that says off ends links and deletes credentials; while
     * the setting is unknown nothing dials and nothing is ended.
     */
    const linkSwitch = yield* Effect.serviceOption(RemoteLinksSwitch);
    const switchState = Option.isSome(linkSwitch)
      ? linkSwitch.value.state
      : Effect.succeed<RemoteLinksState>("off");
    const linksOn = Effect.map(switchState, (state) => state === "on");
    const linksOffError = new LinkRuntimeError({
      reason: "link-ended",
      message: "Links with other computers are off on this computer.",
    });
    const build = options.build ?? "sshcode";
    const registry = new LinkSocketRegistry();
    const waitBeforeReconnect =
      options.waitBeforeReconnect ??
      ((_linkId, _attempt, delayMs) => Effect.sleep(Duration.millis(delayMs)));

    const dialFibers = new Map<string, Fiber.Fiber<void, never>>();
    /** Links waiting to dial again; succeeding one shortens its wait. */
    const dialWaits = new Map<string, Deferred.Deferred<void>>();
    /** An agent or a person here uses this link now: an offline one is dialed soon. */
    const dialSoon = (linkId: string) =>
      Effect.suspend(() => {
        const wait = dialWaits.get(linkId);
        return wait === undefined ? Effect.void : Deferred.succeed(wait, undefined);
      }).pipe(Effect.asVoid);
    const waitToRedial = (linkId: string, attempt: number, offlineSince: number, nowMs: number) =>
      Effect.gen(function* () {
        const delayMs = computeReconnectDelayMs(attempt, yield* Random.next, nowMs - offlineSince);
        const wanted = yield* Deferred.make<void>();
        dialWaits.set(linkId, wanted);
        yield* Effect.raceFirst(
          waitBeforeReconnect(linkId, attempt + 1, delayMs),
          Deferred.await(wanted).pipe(Effect.andThen(Effect.sleep(RECONNECT_WANTED_MS))),
        ).pipe(Effect.ensuring(Effect.sync(() => dialWaits.delete(linkId))));
      });
    const hostFibers = new Map<string, Fiber.Fiber<void, never>>();
    const outboxFlushes = new Map<
      string,
      { readonly handleId: number; fiber?: Fiber.Fiber<void, never> }
    >();
    /**
     * The socket whose outbox went out, or began to, per link. A new message goes straight onto
     * that one only: on a socket still greeting the peer it would overtake the ones that wait.
     */
    const outboxFlushedOn = new Map<string, number>();
    /** Whether a message written now may go straight out, with nothing older before it. */
    const goesStraightOut = (linkId: string, handle: LinkSocketSessionHandle) =>
      handle.isOpen() &&
      linksCache.get(linkId)?.state === "active" &&
      outboxFlushedOn.get(linkId) === handle.id &&
      !outboxWaits.has(linkId) &&
      outboxFlushes.get(linkId)?.handleId !== handle.id;
    /** Links whose peer takes no more messages for now; the fiber asks again with the oldest one. */
    const outboxWaits = new Map<string, Fiber.Fiber<void, never>>();
    /** Links that said so already; the next message taken clears it. */
    const outboxWaitTold = new Set<string>();
    const linksCache = new Map<string, StoredRemoteLink>();
    /** Host facts set before the dialer's first socket made a record; that socket takes them (M3). */
    const earlyFacts = new Map<string, LinkFactsFrame>();
    /** When this socket last carried this side's facts, and whether a paced send waits (M3). */
    const factsSentAt = new Map<string, number>();
    const factsDue = new Set<string>();
    /** Notify the invite host when the link ends. */
    const hostEndHooks = new Map<string, (reason: LinkEndedReason) => Effect.Effect<void>>();
    let nowFallbackId = 1;
    const pendingFileOps = new Map<
      string,
      Map<string, Deferred.Deferred<LinkFileResponsePayload>>
    >();

    const failPendingFileOps = (linkId: string) =>
      Effect.gen(function* () {
        const pending = pendingFileOps.get(linkId);
        if (!pending) return;
        pendingFileOps.delete(linkId);
        for (const deferred of pending.values()) {
          yield* Deferred.succeed(deferred, { ok: false, error: "offline" });
        }
      });

    const stopDialFiber = (linkId: string) =>
      Effect.gen(function* () {
        const fiber = dialFibers.get(linkId);
        if (!fiber) return;
        dialFibers.delete(linkId);
        yield* Fiber.interrupt(fiber);
      });

    const stopAllDialFibers = Effect.gen(function* () {
      const fibers = [...dialFibers.values()];
      dialFibers.clear();
      yield* Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber), { discard: true });
    });

    const stopAllFibersFork = Effect.gen(function* () {
      const fibers = [...dialFibers.values(), ...hostFibers.values()];
      dialFibers.clear();
      hostFibers.clear();
      yield* Effect.forEach(fibers, (fiber) => Effect.forkIn(Fiber.interrupt(fiber), scope), {
        discard: true,
      });
    });

    const store = yield* makeLinkRemoteStore({
      stateDir: options.stateDir,
      ...(options.counterFlushIntervalMs !== undefined
        ? { counterFlushIntervalMs: options.counterFlushIntervalMs }
        : {}),
      // M2: close every socket through the registry first, then non-blocking interrupt of fibers.
      onTamper: registry
        .closeAll(1008, "Link store unavailable")
        .pipe(Effect.andThen(stopAllFibersFork)),
    });

    const deleteCredential = (linkId: string) =>
      secrets.remove(linkCredentialSecretName(linkId)).pipe(Effect.catchCause(() => Effect.void));

    const saveCredential = (linkId: string, token: string) =>
      secrets
        .set(linkCredentialSecretName(linkId), textEncoder.encode(token), { durable: true })
        .pipe(
          Effect.mapError(
            () =>
              new LinkRuntimeError({
                reason: "store-error",
                message: "Could not save link credential.",
              }),
          ),
        );

    /** Undefined when there is none, or a damaged one; fails while the disk would not say. */
    const loadCredential = (linkId: string) =>
      secrets.get(linkCredentialSecretName(linkId), { privateMaxBytes: MAX_CREDENTIAL_BYTES }).pipe(
        Effect.map((opt) => (Option.isSome(opt) ? textDecoder.decode(opt.value) : undefined)),
        Effect.catchDefect(() => Effect.succeed(undefined)),
      );

    const hasConnectionStateChange = (
      previous: StoredRemoteLink | undefined,
      next: StoredRemoteLink,
    ) =>
      previous === undefined ||
      previous.state !== next.state ||
      previous.matchCode !== next.matchCode ||
      previous.offlineSince !== next.offlineSince ||
      previous.endedReason !== next.endedReason;

    const notifyState = (link: StoredRemoteLink) => {
      linksCache.set(link.linkId, link);
      return options.messageSeam.onLinkStateChanged
        ? options.messageSeam
            .onLinkStateChanged(link.linkId, link)
            .pipe(Effect.catchCause(() => Effect.void))
        : Effect.void;
    };

    const persistLink = (link: StoredRemoteLink) =>
      store.putLink(link).pipe(Effect.tap(() => notifyState(link)));

    const mutateLink = (linkId: string, fn: (current: StoredRemoteLink) => StoredRemoteLink) =>
      Effect.gen(function* () {
        let previous: StoredRemoteLink | undefined;
        const updated = yield* store
          .updateLink(linkId, (current) => {
            previous = current;
            return fn(current);
          })
          .pipe(
            // An end holds in the store also when the disk refused it, so it holds here too.
            Effect.tapError(() =>
              store.getLink(linkId).pipe(
                Effect.tap((stored) =>
                  Effect.sync(() => {
                    if (stored) linksCache.set(linkId, stored);
                  }),
                ),
                Effect.ignore,
              ),
            ),
          );
        if (!updated) return undefined;
        linksCache.set(linkId, updated);
        if (hasConnectionStateChange(previous, updated)) {
          yield* notifyState(updated);
        }
        return updated;
      });

    /**
     * Sends this side's latest facts on the open socket of an active link, at most one per facts
     * interval: one asked for sooner goes out when the interval has passed, with the facts current
     * then. Every connect replays them through here.
     */
    const pushFacts = (linkId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const handle = registry.get(linkId);
        const link = linksCache.get(linkId);
        if (!handle || !handle.isOpen() || link?.state !== "active" || !link.localFacts) return;
        const nowMs = yield* Clock.currentTimeMillis;
        const last = factsSentAt.get(linkId);
        const wait = last === undefined ? 0 : last + FACTS_GAP_MS - nowMs;
        if (wait <= 0) {
          factsSentAt.set(linkId, nowMs);
          yield* handle.sendFrame(link.localFacts).pipe(Effect.catchCause(() => Effect.void));
          return;
        }
        if (factsDue.has(linkId)) return;
        factsDue.add(linkId);
        yield* Effect.sleep(wait).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              factsDue.delete(linkId);
              return pushFacts(linkId);
            }),
          ),
          Effect.forkIn(scope),
        );
      });

    const endLink = (
      linkId: string,
      reason: LinkEndedReason,
      opts: { readonly sendUnlinkReason?: string; readonly closeCode?: number } = {},
    ) =>
      Effect.gen(function* () {
        const current =
          linksCache.get(linkId) ??
          (yield* store.getLink(linkId).pipe(Effect.orElseSucceed(() => undefined)));
        if (!current || current.state === "ended") {
          yield* deleteCredential(linkId);
          return;
        }
        const handle = registry.get(linkId);
        if (handle && opts.sendUnlinkReason !== undefined) {
          yield* handle
            .sendFrame({
              t: "unlink",
              ...(opts.sendUnlinkReason ? { reason: opts.sendUnlinkReason } : {}),
            })
            .pipe(Effect.catchCause(() => Effect.void));
        }
        yield* failPendingFileOps(linkId);
        yield* deleteCredential(linkId);
        const hook = hostEndHooks.get(linkId);
        // Revoke the host's credential before saving or publishing the ended link.
        if (hook) yield* hook(reason).pipe(Effect.catchCause(() => Effect.void));
        const nowMs = yield* Clock.currentTimeMillis;
        // Ended before the socket closes, so whoever sees the close (or ends it again) finds it
        // ended, and the host revokes the invitation first (M1).
        // Acknowledgments may have arrived while we were revoking the credential.
        let dropped = 0;
        const updated = yield* mutateLink(linkId, (existing) => {
          dropped = existing.outbox.length;
          return compactEndedLink(existing, reason, nowMs);
        }).pipe(
          Effect.catchCause(() =>
            Effect.sync(() => {
              const kept = linksCache.get(linkId);
              return kept?.state === "ended" ? kept : undefined;
            }),
          ),
        );
        // Nothing is kept for an ended link but its compacted record, which refuses a new socket
        // until the store prunes it; older ended records leave the cache too (L2).
        hostEndHooks.delete(linkId);
        earlyFacts.delete(linkId);
        factsSentAt.delete(linkId);
        factsDue.delete(linkId);
        hostFibers.delete(linkId);
        outboxFlushedOn.delete(linkId);
        outboxWaitTold.delete(linkId);
        for (const [id, cached] of linksCache)
          if (
            cached.state === "ended" &&
            nowMs - (cached.endedAt ?? cached.lastSeenAt) >= ENDED_LINK_RETENTION_MS
          )
            linksCache.delete(id);
        const endingHandle = registry.get(linkId);
        if (endingHandle) {
          yield* endingHandle
            .close(opts.closeCode ?? 1000, "Link ended")
            .pipe(Effect.catchCause(() => Effect.void));
        }
        // Whoever wrote them was told that they go out by themselves.
        if (updated && dropped > 0 && options.messageSeam.onOutboxDropped) {
          yield* options.messageSeam
            .onOutboxDropped(linkId, dropped, "ended")
            .pipe(Effect.catchCause(() => Effect.void));
        }
        if (updated && options.messageSeam.onLinkEnded) {
          yield* options.messageSeam
            .onLinkEnded(linkId, reason)
            .pipe(Effect.catchCause(() => Effect.void));
        }
      });

    /**
     * Switched off: every link ends here at once, its credential deleted. The other side is told
     * only if its socket is open now; otherwise it learns at its next attempt, which is refused.
     * No `unlinking` wait, no dial left running.
     */
    const endAllForSwitchOff = Effect.gen(function* () {
      // A copy: ending a link writes the cache while this walks it.
      for (const link of Array.from(linksCache.values())) {
        if (link.state === "ended") continue;
        const open = registry.get(link.linkId)?.isOpen() === true;
        yield* endLink(link.linkId, "local-unlinked", {
          ...(open ? { sendUnlinkReason: "" } : {}),
          closeCode: 1000,
        });
      }
      yield* stopAllFibersFork;
    });

    // The switch read on after an unknown start: dialer links that never started dial now.
    const resumeDialing = Effect.gen(function* () {
      if (isRequireBlocked(yield* requireGate.requireState)) return;
      for (const link of Array.from(linksCache.values()))
        if (link.role === "dialer" && link.state !== "ended" && !dialFibers.has(link.linkId))
          yield* startDialLoop(link.linkId);
    });

    const endAllForRequiredEncryption = Effect.gen(function* () {
      const all = [...linksCache.values()];
      for (const link of all) {
        if (link.state === "ended") continue;
        yield* endLink(link.linkId, "local-encryption-required", {
          sendUnlinkReason: "encryption",
          closeCode: 1008,
        });
      }
      yield* stopAllFibersFork;
    });

    const stopOutboxFlush = (linkId: string) =>
      Effect.suspend(() => {
        const flush = outboxFlushes.get(linkId);
        outboxFlushes.delete(linkId);
        return flush?.fiber === undefined ? Effect.void : Fiber.interrupt(flush.fiber);
      });

    /**
     * The peer takes no more for now, so everything stays in the outbox. Only the oldest message
     * goes out now and then: once the peer takes it, `onAck` sends the rest, still in order.
     */
    const retryOutboxLater = (linkId: string) =>
      Effect.gen(function* () {
        yield* stopOutboxFlush(linkId);
        if (outboxWaits.has(linkId)) return;
        const fiber = yield* Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(Duration.millis(OUTBOX_RETRY_MS));
            const handle = registry.get(linkId);
            const link = linksCache.get(linkId);
            const oldest = link?.outbox[0];
            // A new socket sends the whole outbox itself.
            if (oldest === undefined || link?.state !== "active" || !handle?.isOpen()) {
              outboxWaits.delete(linkId);
              return;
            }
            yield* handle
              .sendFrame({ t: "msg", id: oldest.id, text: oldest.text, sentAt: oldest.sentAt })
              .pipe(Effect.catchCause(() => Effect.void));
          }
        }).pipe(Effect.forkIn(scope));
        outboxWaits.set(linkId, fiber);
      });

    const flushOutboxOnActiveSocket = (linkId: string) =>
      Effect.gen(function* () {
        yield* stopOutboxFlush(linkId);
        const wait = outboxWaits.get(linkId);
        if (wait) {
          outboxWaits.delete(linkId);
          yield* Fiber.interrupt(wait);
        }
        const handle = registry.get(linkId);
        const current = linksCache.get(linkId);
        if (!handle || !handle.isOpen() || !current || current.state !== "active") return;
        const nowMs = yield* Clock.currentTimeMillis;
        if (pruneExpiredOutbox(current.outbox, nowMs).expiredDropped > 0) {
          // A send holding the store lock may already have pruned these and added its own.
          let dropped = 0;
          yield* mutateLink(linkId, (existing) => {
            const pruned = pruneExpiredOutbox(existing.outbox, nowMs);
            dropped = pruned.expiredDropped;
            return { ...existing, outbox: pruned.outbox };
          }).pipe(Effect.catchCause(() => Effect.void));
          if (dropped > 0 && options.messageSeam.onOutboxDropped) {
            yield* options.messageSeam
              .onOutboxDropped(linkId, dropped, "expired")
              .pipe(Effect.catchCause(() => Effect.void));
          }
        }
        // Read again: a message may have joined while the expired ones were removed.
        const { outbox } = pruneExpiredOutbox(linksCache.get(linkId)?.outbox ?? [], nowMs);
        outboxFlushedOn.set(linkId, handle.id);
        if (outbox.length === 0) return;

        // Track active flush on this socket so concurrent `sendMessage` calls stay behind older
        // queued entries in FIFO order instead of overtaking the paced batches.
        const flushState: { readonly handleId: number; fiber?: Fiber.Fiber<void, never> } = {
          handleId: handle.id,
        };
        outboxFlushes.set(linkId, flushState);
        const dispatched = new Set<string>();

        const clearIfCurrent = () => {
          if (outboxFlushes.get(linkId) === flushState) {
            outboxFlushes.delete(linkId);
          }
        };

        const sendBatch = (entries: ReadonlyArray<OutboxEntry>) =>
          Effect.gen(function* () {
            for (const entry of entries) {
              if (registry.get(linkId)?.id !== handle.id || !handle.isOpen()) return false;
              const live = linksCache.get(linkId);
              if (!live || live.state !== "active") return false;
              if (!live.outbox.some((queued) => queued.id === entry.id)) continue;
              yield* handle
                .sendFrame({ t: "msg", id: entry.id, text: entry.text, sentAt: entry.sentAt })
                .pipe(Effect.catchCause(() => Effect.void));
              dispatched.add(entry.id);
            }
            return true;
          });

        const hasUnsent = () => {
          const live = linksCache.get(linkId);
          return (
            live !== undefined &&
            live.state === "active" &&
            live.outbox.some((queued) => !dispatched.has(queued.id))
          );
        };

        const firstBatch = outbox.slice(0, OUTBOX_FLUSH_BATCH_SIZE);
        const ok = yield* sendBatch(firstBatch);
        const needsPacing = yield* Effect.sync(() => {
          if (!ok || !hasUnsent()) {
            clearIfCurrent();
            return false;
          }
          return true;
        });
        if (!needsPacing) return;

        // Pace remaining (and any newly appended) outbox batches in a scoped fiber so processLoop
        // keeps handling acks/frames and the peer's 20 frames/s cap is never exceeded.
        const fiber = yield* Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(Duration.millis(OUTBOX_FLUSH_WINDOW_MS));
            const nextBatch = yield* Effect.sync(() => {
              if (registry.get(linkId)?.id !== handle.id || !handle.isOpen()) {
                clearIfCurrent();
                return undefined;
              }
              const live = linksCache.get(linkId);
              if (!live || live.state !== "active") {
                clearIfCurrent();
                return undefined;
              }
              const pending = live.outbox
                .filter((queued) => !dispatched.has(queued.id))
                .slice(0, OUTBOX_FLUSH_BATCH_SIZE);
              if (pending.length === 0) {
                clearIfCurrent();
                return undefined;
              }
              return pending;
            });
            if (!nextBatch) break;
            const continued = yield* sendBatch(nextBatch);
            const done = yield* Effect.sync(() => {
              if (!continued || !hasUnsent()) {
                clearIfCurrent();
                return true;
              }
              return false;
            });
            if (done) break;
          }
        }).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.ensuring(Effect.sync(clearIfCurrent)),
          Effect.forkIn(scope),
        );
        flushState.fiber = fiber;
      });

    const buildSessionRateCheckers = (linkId: string) => {
      // H1: read rate counters directly from the store (single source of truth).
      const checkMessageRate = (nowMs: number): Effect.Effect<boolean> =>
        store.getLink(linkId).pipe(
          Effect.map((current) => {
            if (!current) return false;
            const win = pruneTs(
              current.counters.msgWindowTimestamps,
              nowMs,
              LINK_LIMITS.messageWindowMs,
            );
            const day = pruneTs(current.counters.msgDayTimestamps, nowMs, DAY_MS);
            return (
              win.length < LINK_LIMITS.messagesPerWindow && day.length < LINK_LIMITS.messagesPerDay
            );
          }),
          Effect.catchCause(() => Effect.succeed(false)),
        );

      // H1: atomically check and record file-op timestamps in the store (flushed every 60 s and on shutdown).
      const checkFileOpRate = (nowMs: number): Effect.Effect<boolean> =>
        store
          .modifyCountersOnly<{ readonly allowed: boolean; readonly updated: StoredRemoteLink }>(
            linkId,
            (current) => {
              const min = pruneTs(current.counters.fileMinTimestamps, nowMs, MINUTE_MS);
              const day = pruneTs(current.counters.fileDayTimestamps, nowMs, DAY_MS);
              if (
                min.length >= LINK_LIMITS.fileOpsPerMinute ||
                day.length >= LINK_LIMITS.fileOpsPerDay
              ) {
                return [current, { allowed: false, updated: current }];
              }
              const next: StoredRemoteLink = {
                ...current,
                counters: {
                  ...current.counters,
                  fileMinTimestamps: [...min, nowMs],
                  fileDayTimestamps: [...day, nowMs],
                },
              };
              return [next, { allowed: true, updated: next }];
            },
          )
          .pipe(
            Effect.map((res) => {
              if (!res) return false;
              linksCache.set(linkId, res.updated);
              return res.allowed;
            }),
            Effect.catchCause(() => Effect.succeed(false)),
          );

      return { checkMessageRate, checkFileOpRate };
    };

    const runSessionForLink = (input: {
      readonly linkId: string;
      readonly role: "dialer" | "host";
      readonly socket: LinkWireSocket;
      readonly hostMatchCode?: string;
      readonly onRegistered?: Effect.Effect<void>;
      readonly onPendingFacts?: (facts: LinkFactsFrame) => Effect.Effect<void>;
    }) =>
      Effect.gen(function* () {
        const { checkMessageRate, checkFileOpRate } = buildSessionRateCheckers(input.linkId);
        // Contact is stored at most once a minute: no store lock or stamp read per frame (H2).
        let activityStoredAt: number | undefined;
        return yield* runLinkSocketSession({
          linkId: input.linkId,
          role: input.role,
          socket: input.socket,
          registry,
          getLinkState: () => linksCache.get(input.linkId)?.state ?? "ended",
          hasPendingPeerFacts: () => linksCache.get(input.linkId)?.peerFacts !== undefined,
          lookupSeenMessage: (id) =>
            linksCache.get(input.linkId)?.seenMessageIds.find((entry) => entry.id === id)?.status,
          // H1: update dedupe record and message rate counters in the same atomic store mutation.
          recordSeenMessage: (id, status, nowMs) =>
            mutateLink(input.linkId, (existing) => {
              const win = pruneTs(
                existing.counters.msgWindowTimestamps,
                nowMs,
                LINK_LIMITS.messageWindowMs,
              );
              const day = pruneTs(existing.counters.msgDayTimestamps, nowMs, DAY_MS);
              return {
                ...existing,
                lastSeenAt: nowMs,
                seenMessageIds: appendSeenMessageId(existing.seenMessageIds, { id, status }),
                counters: {
                  ...existing.counters,
                  msgWindowTimestamps: [...win, nowMs],
                  msgDayTimestamps: [...day, nowMs],
                },
              };
            }).pipe(
              Effect.map((updated) => updated !== undefined),
              Effect.catchCause(() => Effect.succeed(false)),
            ),
          checkMessageRate,
          checkFileOpRate,
          ...(options.keepaliveIntervalMs !== undefined
            ? { keepaliveIntervalMs: options.keepaliveIntervalMs }
            : {}),
          ...(options.keepaliveTimeoutMs !== undefined
            ? { keepaliveTimeoutMs: options.keepaliveTimeoutMs }
            : {}),
          onRegistered: (handle) =>
            Effect.gen(function* () {
              if (input.onRegistered) {
                yield* input.onRegistered;
              }
              // What ran on a socket this one replaced gets no answer any more.
              yield* failPendingFileOps(input.linkId);
              const current = linksCache.get(input.linkId);
              if (!current) return;
              if (input.role === "dialer") {
                if (current.state === "unlinking") {
                  const sentUnlink = yield* handle
                    .sendFrame({
                      t: "unlink",
                      ...(current.pendingUnlink?.reason
                        ? { reason: current.pendingUnlink.reason }
                        : {}),
                    })
                    .pipe(
                      Effect.as(true),
                      Effect.catchCause(() => Effect.succeed(false)),
                    );
                  yield* handle.close(1000, "Unlinked");
                  if (!sentUnlink) return;
                  yield* deleteCredential(input.linkId);
                  const nowMs = yield* Clock.currentTimeMillis;
                  yield* mutateLink(input.linkId, (existing) =>
                    compactEndedLink(existing, "local-unlinked", nowMs),
                  ).pipe(Effect.catchCause(() => Effect.void));
                  return;
                }
                // §6.1 step 4: dialer opens socket, sends `hello` and one `facts`.
                yield* handle
                  .sendFrame({
                    t: "hello",
                    proto: LINK_PROTOCOL_NAME,
                    versions: [...LINK_PROTOCOL_VERSIONS],
                    caps: [...LINK_BUILD_CAPABILITIES],
                    build,
                  })
                  .pipe(Effect.catchCause(() => Effect.void));
                if (current.localFacts) {
                  // Record factsSentAt so a reconnect-triggered sendFacts paces past the host's
                  // 2 s facts interval instead of being dropped by the host throttle.
                  factsSentAt.set(input.linkId, yield* Clock.currentTimeMillis);
                  yield* handle
                    .sendFrame(current.localFacts)
                    .pipe(Effect.catchCause(() => Effect.void));
                }
              }
            }),
          callbacks: {
            onActivity: () =>
              Effect.gen(function* () {
                const nowMs = yield* Clock.currentTimeMillis;
                if (activityStoredAt !== undefined && nowMs - activityStoredAt < ACTIVITY_STORE_MS)
                  return;
                activityStoredAt = nowMs;
                // H1: update only lastSeenAt in store — never overwrite store counters from cache.
                const updated = yield* store
                  .updateCountersOnly(input.linkId, (existing) => ({
                    ...existing,
                    lastSeenAt: nowMs,
                  }))
                  .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
                if (updated) linksCache.set(input.linkId, updated);
              }),
            onHello: (frame) =>
              Effect.gen(function* () {
                if (input.role !== "host") return;
                const current = linksCache.get(input.linkId);
                if (!current || current.state === "ended") return;
                yield* mutateLink(input.linkId, (existing) => ({
                  ...existing,
                  peerCaps: [...frame.caps],
                })).pipe(Effect.catchCause(() => Effect.void));
                const handle = registry.get(input.linkId);
                if (!handle) return;
                const status = current.state === "active" ? "active" : "pending";
                yield* handle
                  .sendFrame({
                    t: "welcome",
                    v: 1,
                    caps: [...LINK_BUILD_CAPABILITIES],
                    status,
                    ...(status === "pending" && (input.hostMatchCode ?? current.matchCode)
                      ? { matchCode: input.hostMatchCode ?? current.matchCode! }
                      : {}),
                  })
                  .pipe(Effect.catchCause(() => Effect.void));
                if (status === "active") {
                  yield* pushFacts(input.linkId);
                  yield* flushOutboxOnActiveSocket(input.linkId);
                }
              }),
            onWelcome: (frame) =>
              Effect.gen(function* () {
                // C1: only the dialer may accept `welcome` or transition to active from host frames.
                if (input.role !== "dialer") return;
                const nowMs = yield* Clock.currentTimeMillis;
                yield* mutateLink(input.linkId, (existing) => {
                  const { offlineSince: _clearOffline, ...rest } = existing;
                  return {
                    ...rest,
                    peerCaps: [...frame.caps],
                    lastSeenAt: nowMs,
                    ...(existing.state === "pending" &&
                    existing.matchCode === undefined &&
                    frame.matchCode !== undefined
                      ? { matchCode: frame.matchCode }
                      : {}),
                    ...(frame.status === "active" && existing.state === "pending"
                      ? { state: "active" as const }
                      : {}),
                  };
                }).pipe(Effect.catchCause(() => Effect.void));
                if (frame.status === "active") {
                  yield* flushOutboxOnActiveSocket(input.linkId);
                }
              }),
            onApproved: () =>
              Effect.gen(function* () {
                // C1: only the dialer may be moved to active by an `approved` frame.
                if (input.role !== "dialer") return;
                const nowMs = yield* Clock.currentTimeMillis;
                yield* mutateLink(input.linkId, (existing) =>
                  existing.state === "pending"
                    ? { ...existing, state: "active" as const, lastSeenAt: nowMs }
                    : existing,
                ).pipe(Effect.catchCause(() => Effect.void));
                yield* flushOutboxOnActiveSocket(input.linkId);
              }),
            onFacts: (facts, phase) =>
              Effect.gen(function* () {
                // M3: a pending device's later facts (even after reconnect) never replace approval card facts.
                let accepted = false;
                yield* mutateLink(input.linkId, (existing) => {
                  if (existing.state === "pending" && existing.peerFacts !== undefined) {
                    return existing;
                  }
                  accepted = true;
                  return {
                    ...existing,
                    peerFacts: facts,
                  };
                }).pipe(Effect.catchCause(() => Effect.void));
                if (accepted && options.messageSeam.onFacts) {
                  yield* options.messageSeam
                    .onFacts(input.linkId, facts, phase)
                    .pipe(Effect.catchCause(() => Effect.void));
                }
                if (accepted && phase === "pending" && input.onPendingFacts) {
                  yield* input.onPendingFacts(facts).pipe(Effect.catchCause(() => Effect.void));
                }
              }),
            onMessage: (frame) => options.messageSeam.onMessage(input.linkId, frame),
            onAck: (messageId, status) =>
              Effect.gen(function* () {
                outboxWaitTold.delete(input.linkId);
                yield* mutateLink(input.linkId, (existing) => ({
                  ...existing,
                  outbox: existing.outbox.filter((entry) => entry.id !== messageId),
                })).pipe(Effect.catchCause(() => Effect.void));
                if (options.messageSeam.onMessageAck) {
                  yield* options.messageSeam
                    .onMessageAck(input.linkId, messageId, status)
                    .pipe(Effect.catchCause(() => Effect.void));
                }
                if (outboxWaits.has(input.linkId)) yield* flushOutboxOnActiveSocket(input.linkId);
              }),
            onRefused: (messageId, reason) =>
              Effect.gen(function* () {
                if (messageId !== undefined && (reason === "rate" || reason === "busy")) {
                  // One no longer in the outbox was given up on or taken already.
                  const waits = linksCache
                    .get(input.linkId)
                    ?.outbox.some((entry) => entry.id === messageId);
                  if (!waits) return;
                  yield* retryOutboxLater(input.linkId);
                  if (outboxWaitTold.has(input.linkId)) return;
                  outboxWaitTold.add(input.linkId);
                } else if (messageId !== undefined) {
                  yield* mutateLink(input.linkId, (existing) => ({
                    ...existing,
                    outbox: existing.outbox.filter((entry) => entry.id !== messageId),
                  })).pipe(Effect.catchCause(() => Effect.void));
                }
                if (options.messageSeam.onMessageRefused) {
                  yield* options.messageSeam
                    .onMessageRefused(input.linkId, messageId, reason)
                    .pipe(Effect.catchCause(() => Effect.void));
                }
                if (reason === "version") {
                  yield* endLink(input.linkId, "version-mismatch", { closeCode: 1008 });
                } else if (reason === "ended") {
                  yield* endLink(input.linkId, "remote-ended", { closeCode: 1000 });
                }
              }),
            ...(options.fileSeam
              ? {
                  onFileRequest: (frame: LinkFileFrame) => {
                    const current = linksCache.get(input.linkId);
                    if (
                      !current ||
                      current.state !== "active" ||
                      (frame.op === "write" &&
                        !current.peerCaps?.includes(LINK_CAPABILITIES.filesWrite))
                    ) {
                      return Effect.succeed({ ok: false as const, error: "policy" as const });
                    }
                    return options.fileSeam!.onFileRequest(input.linkId, frame);
                  },
                }
              : {}),
            onFileResponse: (requestId, response) =>
              Effect.gen(function* () {
                const linkPending = pendingFileOps.get(input.linkId);
                const deferred = linkPending?.get(requestId);
                if (!deferred) return;
                linkPending!.delete(requestId);
                yield* Deferred.succeed(deferred, response);
              }),
            onUnlink: (reason) =>
              endLink(
                input.linkId,
                reason === "declined" && linksCache.get(input.linkId)?.state === "pending"
                  ? "remote-declined"
                  : reason === "encryption"
                    ? "remote-encryption-required"
                    : "remote-unlinked",
                { closeCode: 1000 },
              ),
          },
        }).pipe(
          // A replaced socket can end long after its successor began, which has its own work.
          Effect.ensuring(
            Effect.suspend(() =>
              registry.get(input.linkId) === undefined
                ? failPendingFileOps(input.linkId)
                : Effect.void,
            ),
          ),
        );
      });

    const startDialLoop = (linkId: string) =>
      Effect.gen(function* () {
        yield* stopDialFiber(linkId);
        const loop = Effect.gen(function* () {
          let attempt = 0;
          /** Waits for the next try; false when the link ended meanwhile. */
          const waitOffline = (nowMs: number) =>
            Effect.gen(function* () {
              const latest = linksCache.get(linkId);
              if (!latest || latest.state === "ended") return false;
              if (latest.offlineSince === undefined) {
                yield* mutateLink(linkId, (existing) => ({
                  ...existing,
                  offlineSince: nowMs,
                })).pipe(Effect.catchCause(() => Effect.void));
              }
              yield* waitToRedial(linkId, attempt, latest.offlineSince ?? nowMs, nowMs);
              attempt += 1;
              return true;
            });
          while (true) {
            const current = linksCache.get(linkId);
            if (
              !current ||
              current.state === "ended" ||
              current.role !== "dialer" ||
              !current.origin
            ) {
              break;
            }
            // Links switched off: this attempt never starts, and the link ends here. Unknown:
            // it never starts either, and the link waits for the switch to read on again.
            const state = yield* switchState;
            if (state === "off") {
              yield* endLink(linkId, "local-unlinked");
              break;
            }
            if (state === "unknown") break;
            // §11: Check dialer's own require state before every dial attempt.
            const reqState = yield* requireGate.requireState;
            if (isRequireBlocked(reqState)) {
              yield* endAllForRequiredEncryption;
              break;
            }
            const nowMs = yield* Clock.currentTimeMillis;
            // §6.8: 30 days without contact ends the link.
            if (nowMs - current.lastSeenAt >= LINK_LIMITS.credentialIdleMs) {
              yield* endLink(linkId, "idle-expired");
              break;
            }
            // §6.9: queued unlink expires after 7 days; delete credential and end.
            if (
              current.state === "unlinking" &&
              current.pendingUnlink &&
              nowMs - current.pendingUnlink.queuedAt >= LINK_LIMITS.outboxMaxAgeMs
            ) {
              yield* endLink(linkId, "local-unlinked");
              break;
            }
            const credential = yield* loadCredential(linkId).pipe(Effect.result);
            if (credential._tag === "Failure") {
              // Too many open files, or a disk that is away: the link is fine, so try again.
              yield* Effect.logWarning("Could not read a link's credential; trying again later");
              if (!(yield* waitOffline(nowMs))) break;
              continue;
            }
            const token = credential.success;
            if (!token) {
              yield* endLink(linkId, "missing-credential");
              break;
            }

            const opened = yield* options.transport
              .openSocket(current.origin, token)
              .pipe(Effect.result);
            if (opened._tag === "Failure") {
              const err = opened.failure;
              if (err.reason === "unauthorized") {
                // §6.9: 401 on dialer ends the link and deletes the credential.
                const reason: LinkEndedReason =
                  current.state === "unlinking"
                    ? "local-unlinked"
                    : current.state === "pending"
                      ? "remote-declined"
                      : "remote-ended";
                yield* endLink(linkId, reason);
                break;
              }
              if (!(yield* waitOffline(nowMs))) break;
              continue;
            }

            // Connected! Clear offline marker.
            factsSentAt.delete(linkId);
            const connectedAt = yield* Clock.currentTimeMillis;
            yield* mutateLink(linkId, (existing) => {
              const { offlineSince: _clear, ...rest } = existing;
              return { ...rest, lastSeenAt: connectedAt };
            }).pipe(Effect.catchCause(() => Effect.void));

            yield* runSessionForLink({
              linkId,
              role: "dialer",
              socket: opened.success,
            });

            const afterClose = linksCache.get(linkId);
            if (!afterClose || afterClose.state === "ended") break;
            const closedAt = yield* Clock.currentTimeMillis;
            // One that takes the connection and hangs up at once is as good as offline.
            if (closedAt - connectedAt >= RECONNECT_RESET_AFTER_MS) attempt = 0;
            if (afterClose.offlineSince === undefined) {
              yield* mutateLink(linkId, (existing) => ({
                ...existing,
                offlineSince: closedAt,
              })).pipe(Effect.catchCause(() => Effect.void));
            }
            yield* waitToRedial(linkId, attempt, closedAt, closedAt);
            attempt += 1;
          }
        }).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.ensuring(
            Effect.sync(() => {
              dialFibers.delete(linkId);
            }),
          ),
        );

        const fiber = yield* Effect.forkIn(loop, scope);
        dialFibers.set(linkId, fiber);
      });

    // Load persisted links from `<stateDir>/link-remote.json` (boot locked down if corrupt, M2).
    const initialLinks = yield* store.listLinks.pipe(
      Effect.catchTags({
        LinkRemoteStoreError: () => Effect.succeed([] as ReadonlyArray<StoredRemoteLink>),
      }),
    );
    for (const link of initialLinks) {
      linksCache.set(link.linkId, link);
      // A killed host never wrote that its links went offline. Nobody is connected at start, so
      // each is offline since it was last heard from until the other computer comes back.
      if (link.role === "host" && link.state === "active" && link.offlineSince === undefined)
        yield* mutateLink(link.linkId, (current) => ({
          ...current,
          offlineSince: current.lastSeenAt,
        })).pipe(Effect.ignore);
    }

    // Watch dialer require gate (§11): immediately end all remote links when `on` or `locked`.
    // Links switched off at start: nothing dials, before any other service has run.
    const initialRequire = yield* requireGate.requireState;
    const initialSwitch = yield* switchState;
    if (initialSwitch === "off") {
      yield* endAllForSwitchOff;
    } else if (initialSwitch === "unknown") {
      // Setting unreadable: nothing dials and nothing ends until it reads on or off.
    } else if (isRequireBlocked(initialRequire)) {
      yield* endAllForRequiredEncryption;
    } else {
      // Resume dialing for surviving non-ended dialer links across restarts (§6.8).
      for (const link of initialLinks) {
        if (link.role === "dialer" && link.state !== "ended") {
          yield* startDialLoop(link.linkId);
        }
      }
    }

    yield* requireGate.changes.pipe(
      Stream.runForEach((nextState) =>
        isRequireBlocked(nextState) ? endAllForRequiredEncryption : Effect.void,
      ),
      Effect.catchCause(() => Effect.void),
      Effect.forkIn(scope),
    );
    if (Option.isSome(linkSwitch))
      yield* linkSwitch.value.changes.pipe(
        Stream.runForEach((state) =>
          state === "off" ? endAllForSwitchOff : state === "on" ? resumeDialing : Effect.void,
        ),
        Effect.catchCause(() => Effect.void),
        Effect.forkIn(scope),
      );

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* stopAllDialFibers;
        for (const flush of outboxFlushes.values()) {
          if (flush.fiber) yield* Fiber.interrupt(flush.fiber);
        }
        outboxFlushes.clear();
        for (const fiber of outboxWaits.values()) {
          yield* Fiber.interrupt(fiber);
        }
        outboxWaits.clear();
        for (const fiber of hostFibers.values()) {
          yield* Fiber.interrupt(fiber);
        }
        hostFibers.clear();
        yield* registry.closeAll(1000, "Server shutting down");
        for (const linkId of Array.from(pendingFileOps.keys())) {
          yield* failPendingFileOps(linkId);
        }
      }),
    );

    const redeemInvite: LinkRuntimeService["redeemInvite"] = (inviteUrl) =>
      Effect.gen(function* () {
        if (!(yield* linksOn)) return yield* Effect.fail(linksOffError);
        // §11: Refuse paste when require is `on` or `locked` before any network call.
        const reqBefore = yield* requireGate.requireState;
        if (isRequireBlocked(reqBefore)) {
          return yield* Effect.fail(
            new LinkRuntimeError({
              reason: "encryption-required",
              message: "Remote links are unavailable while end-to-end encryption is required.",
            }),
          );
        }

        const parsed = yield* parseLinkInviteUrlEffect(inviteUrl);
        const redeemed = yield* options.transport.redeemInvite(parsed);
        return (input) => acceptRedeemed({ ...input, ...redeemed, origin: parsed.origin });
      });

    const acceptInvite: LinkRuntimeService["acceptInvite"] = ({ inviteUrl, ...input }) =>
      Effect.flatMap(redeemInvite(inviteUrl), (accept) => accept(input));

    const acceptRedeemed = ({
      accessToken,
      matchCode,
      origin,
      ...input
    }: LinkRedeemResult & {
      readonly linkId: string;
      readonly localFacts: LinkFactsFrame;
      readonly origin: string;
    }) =>
      Effect.gen(function* () {
        // Re-check require state after async network call before persisting credential.
        const reqAfter = yield* requireGate.requireState;
        if (isRequireBlocked(reqAfter)) {
          return yield* Effect.fail(
            new LinkRuntimeError({
              reason: "encryption-required",
              message: "Remote links are unavailable while end-to-end encryption is required.",
            }),
          );
        }

        // Switched off during the redemption: nothing is stored.
        if (!(yield* linksOn)) return yield* Effect.fail(linksOffError);
        yield* saveCredential(input.linkId, accessToken);
        const nowMs = yield* Clock.currentTimeMillis;
        const record: StoredRemoteLink = {
          linkId: input.linkId,
          role: "dialer",
          origin,
          state: "pending",
          ...(matchCode !== undefined ? { matchCode } : {}),
          createdAt: nowMs,
          lastSeenAt: nowMs,
          peerCaps: [],
          localFacts: input.localFacts,
          outbox: [],
          seenMessageIds: [],
          counters: emptyLinkCounters(),
        };
        yield* persistLink(record).pipe(Effect.tapError(() => deleteCredential(input.linkId)));
        yield* startDialLoop(input.linkId);
        return record;
      });

    const sendMessage: LinkRuntimeService["sendMessage"] = (linkId, text, stableId) =>
      Effect.gen(function* () {
        if (!(yield* linksOn)) return yield* Effect.fail(linksOffError);
        const reqState = yield* requireGate.requireState;
        if (isRequireBlocked(reqState)) {
          return yield* Effect.fail(
            new LinkRuntimeError({
              reason: "encryption-required",
              message: "Remote links are unavailable while end-to-end encryption is required.",
            }),
          );
        }
        const current = linksCache.get(linkId);
        if (!current) {
          return yield* Effect.fail(
            new LinkRuntimeError({
              reason: "link-not-found",
              message: "This link is gone. It may have been removed on the other computer.",
            }),
          );
        }
        if (current.state === "ended" || current.state === "unlinking") {
          return yield* Effect.fail(
            new LinkRuntimeError({ reason: "link-ended", message: "Link has ended." }),
          );
        }
        const bytes = textEncoder.encode(text).byteLength;
        if (text.includes("\u0000") || bytes > LINK_LIMITS.messageBytes) {
          return yield* Effect.fail(
            new LinkRuntimeError({
              reason: "invalid-message",
              message: "Message exceeds 16 KiB or contains NUL bytes.",
            }),
          );
        }

        const nowMs = yield* Clock.currentTimeMillis;
        const sentAt = DateTime.formatIso(yield* DateTime.now);
        const id =
          stableId ??
          `m-${(yield* crypto.randomUUIDv4().pipe(
            Effect.mapError(
              () =>
                new LinkRuntimeError({
                  reason: "store-error",
                  message: "Could not generate message id.",
                }),
            ),
          )).replaceAll("-", "")}`;
        let entry: OutboxEntry = { id, text, sentAt, queuedAt: nowMs, bytes };
        let expiredDropped = 0;
        let full = false;
        let ended = false;
        // Decided on the stored record: another message may have been written meanwhile, or the
        // link ended.
        yield* mutateLink(linkId, (existing) => {
          ended = existing.state === "ended" || existing.state === "unlinking";
          if (ended) return existing;
          // An interrupted send can have reached disk before the cache. Check
          // for the same id under the store lock and resend its original frame.
          const waiting = existing.outbox.find((queued) => queued.id === id);
          if (waiting !== undefined) {
            entry = waiting;
            return existing;
          }
          const result = enqueueOutboxEntry(existing.outbox, entry, nowMs);
          full = result.overflowDropped > 0;
          if (full) return existing;
          expiredDropped = result.expiredDropped;
          return { ...existing, outbox: result.outbox };
        });
        if (ended) {
          return yield* Effect.fail(
            new LinkRuntimeError({ reason: "link-ended", message: "Link has ended." }),
          );
        }
        // The sender hears of a full outbox now. Making room would lose an older message whose
        // sender was told it arrives.
        if (full) {
          return yield* Effect.fail(
            new LinkRuntimeError({
              reason: "outbox-full",
              message: "Too many messages wait for the other computer.",
            }),
          );
        }

        if (expiredDropped > 0 && options.messageSeam.onOutboxDropped) {
          yield* options.messageSeam
            .onOutboxDropped(linkId, expiredDropped, "expired")
            .pipe(Effect.catchCause(() => Effect.void));
        }

        const handle = registry.get(linkId);
        if (handle !== undefined && goesStraightOut(linkId, handle)) {
          const sent = yield* handle
            .sendFrame({ t: "msg", id, text: entry.text, sentAt: entry.sentAt })
            .pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            );
          if (sent) return { id, delivery: "sent" as const };
        }
        yield* dialSoon(linkId);
        return { id, delivery: "queued" as const };
      });

    const sendFacts: LinkRuntimeService["sendFacts"] = (linkId, facts) =>
      Effect.gen(function* () {
        if (!(yield* linksOn)) return yield* Effect.fail(linksOffError);
        // M1 (§11): Refuse sending facts when end-to-end encryption is required (`on` or `locked`).
        const reqState = yield* requireGate.requireState;
        if (isRequireBlocked(reqState)) {
          return yield* Effect.fail(
            new LinkRuntimeError({
              reason: "encryption-required",
              message: "Remote links are unavailable while end-to-end encryption is required.",
            }),
          );
        }
        const current = linksCache.get(linkId);
        if (!current) {
          // A host link approved before the dialer ever connected has no record yet: its first
          // socket takes these facts (M3). Bounded by the number of active invitations.
          if (earlyFacts.size < EARLY_FACTS_CAP || earlyFacts.has(linkId))
            earlyFacts.set(linkId, facts);
          return;
        }
        if (current.state === "ended" || current.state === "unlinking") return;
        yield* mutateLink(linkId, (existing) => ({ ...existing, localFacts: facts }));
        yield* pushFacts(linkId);
      });

    const sendFileRequest: LinkRuntimeService["sendFileRequest"] = (linkId, request) =>
      Effect.gen(function* () {
        if (!(yield* linksOn)) return { ok: false as const, error: "offline" as const };
        const reqState = yield* requireGate.requireState;
        if (isRequireBlocked(reqState)) return { ok: false as const, error: "offline" as const };
        const current = linksCache.get(linkId);
        const handle = registry.get(linkId);
        // §6.8: File request while offline returns immediate `offline`; never queued.
        if (!current || current.state !== "active" || !handle || !handle.isOpen()) {
          yield* dialSoon(linkId);
          return { ok: false as const, error: "offline" as const };
        }
        if (request.op === "write" && !current.peerCaps?.includes(LINK_CAPABILITIES.filesWrite)) {
          return { ok: false as const, error: "policy" as const };
        }
        const content = request.op === "write" ? request.args.content : undefined;
        if (content !== undefined && Buffer.byteLength(content) > LINK_LIMITS.writeFileBytes) {
          return { ok: false as const, error: "too_large" as const };
        }
        const uuid = yield* crypto
          .randomUUIDv4()
          .pipe(Effect.orElseSucceed(() => String(nowFallbackId++)));
        const id = `f-${uuid.replaceAll("-", "")}`;
        const deferred = yield* Deferred.make<LinkFileResponsePayload>();
        let linkMap = pendingFileOps.get(linkId);
        if (!linkMap) {
          linkMap = new Map();
          pendingFileOps.set(linkId, linkMap);
        }
        linkMap.set(id, deferred);

        let frame: LinkFileFrame = { t: "file", id, ...request };
        if (request.op === "write" && content !== undefined) {
          const encoded = yield* encodeFileFrame(frame).pipe(Effect.result);
          if (encoded._tag === "Failure") {
            linkMap.delete(id);
            return { ok: false as const, error: "invalid" as const };
          }
          if (Buffer.byteLength(encoded.success) > LINK_LIMITS.frameBytes) {
            const bytes = Buffer.from(content, "utf8");
            if (bytes.toString("utf8") !== content) {
              linkMap.delete(id);
              return { ok: false as const, error: "invalid" as const };
            }
            frame = {
              t: "file",
              id,
              op: "write",
              args: {
                path: request.args.path,
                baseVersion: request.args.baseVersion,
                contentBase64: bytes.toString("base64"),
              },
            };
          }
        }

        const sendOk = yield* handle.sendFrame(frame).pipe(
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        );
        if (!sendOk) {
          linkMap.delete(id);
          return { ok: false as const, error: "offline" as const };
        }

        return yield* Deferred.await(deferred).pipe(
          Effect.timeoutOption(Duration.millis(LINK_LIMITS.fileOpTimeoutMs)),
          Effect.map((opt): LinkFileResponsePayload =>
            opt._tag === "Some" ? opt.value : { ok: false, error: "offline" },
          ),
          Effect.ensuring(
            Effect.sync(() => {
              pendingFileOps.get(linkId)?.delete(id);
            }),
          ),
        );
      });

    const unlink: LinkRuntimeService["unlink"] = (linkId, reason) =>
      Effect.gen(function* () {
        const current = linksCache.get(linkId);
        if (!current) {
          // Unlinked before the dialer ever connected: its early facts go too (review 3 L3).
          earlyFacts.delete(linkId);
          return yield* Effect.fail(
            new LinkRuntimeError({
              reason: "link-not-found",
              message: "This link is gone. It may have been removed on the other computer.",
            }),
          );
        }
        if (current.state === "ended") return;
        // Links switched off: ended here at once; the other side is told only if online now.
        const state = yield* switchState;
        if (state === "unknown") return yield* Effect.fail(linksOffError);
        if (state === "off") {
          const open = registry.get(linkId)?.isOpen() === true;
          yield* endLink(linkId, "local-unlinked", {
            ...(open ? { sendUnlinkReason: reason ?? "" } : {}),
            closeCode: 1000,
          });
          yield* stopDialFiber(linkId);
          return;
        }
        // M1 (§11): Encryption-required shutdown ends immediately and deletes credentials even offline.
        if (reason === "encryption") {
          yield* endLink(linkId, "local-encryption-required", {
            sendUnlinkReason: "encryption",
            closeCode: 1008,
          });
          yield* stopDialFiber(linkId);
          return;
        }
        const handle = registry.get(linkId);
        if (handle && handle.isOpen()) {
          // Online: send unlink immediately, close socket, delete credential, end link, then stop dial loop.
          yield* endLink(linkId, "local-unlinked", {
            sendUnlinkReason: reason ?? "",
            closeCode: 1000,
          });
          yield* stopDialFiber(linkId);
          return;
        }
        if (current.role === "dialer") {
          // Offline dialer (§6.9): immediate locally, queue unlink frame up to 7 days
          // until delivered or 401 or 7 days elapse, then delete credential.
          yield* failPendingFileOps(linkId);
          const nowMs = yield* Clock.currentTimeMillis;
          let dropped = 0;
          const updated = yield* mutateLink(linkId, (existing) => {
            dropped = existing.outbox.length;
            return {
              ...existing,
              state: "unlinking",
              endedReason: "local-unlinked",
              outbox: [],
              pendingUnlink: {
                ...(reason !== undefined ? { reason } : {}),
                queuedAt: nowMs,
              },
            };
          }).pipe(Effect.orElseSucceed(() => undefined));
          if (updated && dropped > 0 && options.messageSeam.onOutboxDropped) {
            yield* options.messageSeam
              .onOutboxDropped(linkId, dropped, "ended")
              .pipe(Effect.catchCause(() => Effect.void));
          }
          if (options.messageSeam.onLinkEnded) {
            yield* options.messageSeam
              .onLinkEnded(linkId, "local-unlinked")
              .pipe(Effect.catchCause(() => Effect.void));
          }
          if (!dialFibers.has(linkId)) {
            yield* startDialLoop(linkId);
          }
          return;
        }
        // Host offline: end immediately (L3 revokes share credential so dialer sees 401).
        yield* endLink(linkId, "local-unlinked");
      });

    const attachHostSocket: LinkRuntimeService["attachHostSocket"] = (input) =>
      Effect.gen(function* () {
        const existing = linksCache.get(input.linkId);
        // Links switched off: no socket is attached (the listener already answers 404).
        if (!(yield* linksOn)) {
          yield* input.socket.close(1008, "Link ended").pipe(Effect.catchCause(() => Effect.void));
          return;
        }
        // M1 (§11): Refuse attaching any host socket while encryption is required (`on` or `locked`).
        const reqState = yield* requireGate.requireState;
        if (isRequireBlocked(reqState)) {
          yield* input.socket
            .close(1008, "Encryption required")
            .pipe(Effect.catchCause(() => Effect.void));
          if (existing && existing.state !== "ended") {
            yield* endLink(input.linkId, "local-encryption-required", { closeCode: 1008 });
          }
          return;
        }
        // Ended links never accept new sockets.
        if (existing?.state === "ended") {
          yield* input.socket.close(1008, "Link ended").pipe(Effect.catchCause(() => Effect.void));
          return;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        if (input.onEnded) hostEndHooks.set(input.linkId, input.onEnded);
        const localFacts = input.localFacts ?? earlyFacts.get(input.linkId);
        earlyFacts.delete(input.linkId);
        // A new socket is a new session on the other side too: its first facts are on time.
        factsSentAt.delete(input.linkId);
        if (!existing) {
          const record: StoredRemoteLink = {
            linkId: input.linkId,
            role: "host",
            state: input.initialState,
            ...(input.matchCode !== undefined ? { matchCode: input.matchCode } : {}),
            ...(localFacts !== undefined ? { localFacts } : {}),
            createdAt: nowMs,
            lastSeenAt: nowMs,
            peerCaps: [],
            outbox: [],
            seenMessageIds: [],
            counters: emptyLinkCounters(),
          };
          yield* persistLink(record);
        } else {
          // Connected again: the host's record is online (M4A). Never downgrade an already-active
          // host link back to pending if `notifyHostApproved` raced ahead of socket attach.
          yield* mutateLink(input.linkId, (current) => {
            const { offlineSince: _online, ...rest } = current;
            const nextState =
              current.state === "ended"
                ? "ended"
                : current.state === "active"
                  ? "active"
                  : input.initialState;
            return {
              ...rest,
              state: nextState,
              ...(nextState === "pending" && input.matchCode !== undefined
                ? { matchCode: input.matchCode }
                : {}),
              ...(localFacts !== undefined ? { localFacts } : {}),
              lastSeenAt: nowMs,
            };
          });
        }

        const registered = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkIn(
          runSessionForLink({
            linkId: input.linkId,
            role: "host",
            socket: input.socket,
            ...(input.matchCode !== undefined ? { hostMatchCode: input.matchCode } : {}),
            ...(input.onPendingFacts ? { onPendingFacts: input.onPendingFacts } : {}),
            onRegistered: Deferred.succeed(registered, undefined).pipe(Effect.asVoid),
          }).pipe(
            Effect.asVoid,
            // The dialer went away and no newer socket took its place: offline since now (M4A).
            Effect.ensuring(
              Effect.gen(function* () {
                if (registry.get(input.linkId)?.isOpen() === true) return;
                const latest = linksCache.get(input.linkId);
                if (latest?.state !== "active" || latest.offlineSince !== undefined) return;
                const closedAt = yield* Clock.currentTimeMillis;
                yield* mutateLink(input.linkId, (current) =>
                  current.state === "active" && current.offlineSince === undefined
                    ? { ...current, offlineSince: closedAt }
                    : current,
                ).pipe(Effect.catchCause(() => Effect.void));
              }),
            ),
          ),
          scope,
        );
        hostFibers.set(input.linkId, fiber);
        // A session forked while the runtime's scope closes (shutdown) never registers.
        yield* Effect.raceFirst(Deferred.await(registered), Fiber.await(fiber).pipe(Effect.asVoid));
      });

    const notifyHostApproved: LinkRuntimeService["notifyHostApproved"] = (linkId) =>
      Effect.gen(function* () {
        if (!(yield* linksOn)) return;
        // M1 (§11): Never approve when encryption is required (`on` or `locked`).
        const reqState = yield* requireGate.requireState;
        if (isRequireBlocked(reqState)) {
          const existing = linksCache.get(linkId);
          if (existing && existing.state !== "ended") {
            yield* endLink(linkId, "local-encryption-required", {
              sendUnlinkReason: "encryption",
              closeCode: 1008,
            });
          }
          return;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const existing = linksCache.get(linkId);
        if (!existing) {
          // Host approved before the dialer's first WebSocket attached: persist an active offline
          // host record now so outgoing messages and facts queue durably until the dialer connects.
          const localFacts = earlyFacts.get(linkId);
          earlyFacts.delete(linkId);
          const record: StoredRemoteLink = {
            linkId,
            role: "host",
            state: "active",
            offlineSince: nowMs,
            ...(localFacts !== undefined ? { localFacts } : {}),
            createdAt: nowMs,
            lastSeenAt: nowMs,
            peerCaps: [],
            outbox: [],
            seenMessageIds: [],
            counters: emptyLinkCounters(),
          };
          yield* persistLink(record);
          return;
        }
        let transitioned = false;
        const updated = yield* mutateLink(linkId, (current) => {
          if (current.state !== "pending") return current;
          transitioned = true;
          const { matchCode: _dropMatchCode, ...rest } = current;
          return { ...rest, state: "active" as const, lastSeenAt: nowMs };
        });
        if (!updated || !transitioned) return;
        const handle = registry.get(linkId);
        if (handle && handle.isOpen()) {
          yield* handle.sendFrame({ t: "approved" }).pipe(Effect.catchCause(() => Effect.void));
          yield* pushFacts(linkId);
          yield* flushOutboxOnActiveSocket(linkId);
        }
      });

    return {
      redeemInvite,
      acceptInvite,
      sendMessage,
      sendFacts,
      sendFileRequest,
      unlink,
      getLink: (linkId) => store.getLink(linkId),
      listLinks: store.listLinks,
      endOrphan: (linkId) =>
        Effect.gen(function* () {
          const open = registry.get(linkId)?.isOpen() === true;
          yield* endLink(linkId, "local-unlinked", {
            ...(open ? { sendUnlinkReason: "" } : {}),
            closeCode: 1000,
          });
          yield* stopDialFiber(linkId);
        }),
      isConnected: (linkId) => Effect.sync(() => registry.get(linkId)?.isOpen() === true),
      attachHostSocket,
      notifyHostApproved,
      stateDir: options.stateDir,
      flushStore: store.flush,
      // One facts revision per link from the first facts ever kept, early (before the dialer's
      // first socket made a record) or not: the counter never falls behind facts already sent (M1).
      getInbox: (linkId) =>
        Effect.map(store.getLink(linkId), (link): LinkInbox | undefined => {
          const sentRev = (link ? link.localFacts : earlyFacts.get(linkId))?.rev ?? 0;
          const inbox = link?.inbox;
          if (inbox === undefined)
            return sentRev === 0 ? undefined : { held: [], nextMessage: 0, factsRev: sentRev };
          return inbox.factsRev >= sentRev ? inbox : { ...inbox, factsRev: sentRev };
        }),
      setInbox: (linkId, inbox) =>
        store
          .updateLink(linkId, (current) => {
            const { inbox: _previous, ...rest } = current;
            return inbox === undefined ? rest : { ...rest, inbox };
          })
          .pipe(
            Effect.tap((updated) =>
              Effect.sync(() => {
                if (updated) linksCache.set(linkId, updated);
              }),
            ),
            Effect.asVoid,
          ),
    };
  });
