import {
  LINK_LIMITS,
  LinkFrame as LinkFrameSchema,
  type LinkFactsFrame,
  type LinkFileErrorCode,
  type LinkFileFrame,
  type LinkFileListResult,
  type LinkFileReadResult,
  type LinkFileSearchResult,
  type LinkFileWriteResult,
  type LinkFrame,
  type LinkFrameType,
} from "@t3tools/contracts";
import { decodeLinkFrame } from "@t3tools/shared/linkFrames";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import {
  LINK_BACKPRESSURE_TIMEOUT_MS,
  LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES,
  LinkSocketSendError,
  type LinkWireSocket,
} from "./LinkDialerTransport.ts";

const encodeLinkFrame = Schema.encodeEffect(Schema.fromJsonString(LinkFrameSchema));

export type LinkMsgFrame = Extract<LinkFrame, { readonly t: "msg" }>;
export type LinkRefusedReason = Extract<LinkFrame, { readonly t: "refused" }>["reason"];
export type LinkAckStatus = Extract<LinkFrame, { readonly t: "ack" }>["status"];
export type LinkSessionRole = "dialer" | "host";
export type LinkSessionState = "pending" | "active" | "unlinking" | "ended";

export type LinkFramePolicyDecision = "allow" | "refuse-policy-and-malformed" | "malformed";

/**
 * Authoritative role-by-frame-by-state receive table for `sshcode-link/1` (§6.1, §7, C1).
 * - Only the dialer may receive `welcome` and `approved`; the host becomes active solely via `notifyHostApproved`.
 * - Only the host may receive `hello` and pending `facts`.
 * - `msg` and `file` outside `active` reply with a `policy` refusal and count as malformed.
 * - Any disallowed frame counts toward the malformed threshold (10/min -> close 1008) and changes nothing.
 */
export const LINK_FRAME_POLICY: Record<
  LinkFrameType,
  Record<LinkSessionRole, ReadonlyArray<LinkSessionState>>
> = {
  hello: { host: ["pending", "active"], dialer: [] },
  welcome: { host: [], dialer: ["pending", "active"] },
  approved: { host: [], dialer: ["pending"] },
  facts: { host: ["pending", "active"], dialer: ["active"] },
  msg: { host: ["active"], dialer: ["active"] },
  ack: { host: ["active"], dialer: ["active"] },
  refused: { host: ["pending", "active"], dialer: ["pending", "active"] },
  file: { host: ["active"], dialer: ["active"] },
  "file-res": { host: ["active"], dialer: ["active"] },
  unlink: {
    host: ["pending", "active", "unlinking"],
    dialer: ["pending", "active", "unlinking"],
  },
  ping: { host: ["pending", "active"], dialer: ["pending", "active"] },
  pong: { host: ["pending", "active"], dialer: ["pending", "active"] },
};

/** Single enforcement point for the role-by-frame-by-state receive policy (C1). */
export const evaluateLinkFramePolicy = (
  frame: LinkFrame,
  role: LinkSessionRole,
  state: LinkSessionState,
): LinkFramePolicyDecision => {
  const allowedStates = LINK_FRAME_POLICY[frame.t][role];
  if (!allowedStates.includes(state)) {
    if (frame.t === "msg" || frame.t === "file") {
      return "refuse-policy-and-malformed";
    }
    return "malformed";
  }
  if (frame.t === "refused" && state === "pending") {
    if (frame.id !== undefined) return "malformed";
    if (frame.reason === "version") return "allow";
    if (role === "dialer" && frame.reason === "ended") return "allow";
    return "malformed";
  }
  return "allow";
};

export type LinkMessageDisposition =
  | LinkAckStatus
  | { readonly refused: Exclude<LinkRefusedReason, "version"> };

export type LinkFileResponsePayload =
  | {
      readonly ok: true;
      readonly result:
        | LinkFileListResult
        | LinkFileReadResult
        | LinkFileSearchResult
        | LinkFileWriteResult;
    }
  | { readonly ok: false; readonly error: LinkFileErrorCode };

export interface LinkSocketSessionHandle {
  readonly id: number;
  readonly linkId: string;
  readonly sendFrame: (frame: LinkFrame) => Effect.Effect<void, LinkSocketSendError>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
  readonly isOpen: () => boolean;
}

const FRAME_WINDOW_MS = 1_000;
const MINUTE_WINDOW_MS = 60_000;
const BACKPRESSURE_POLL_MS = 50;
/** Repeated facts/ping throttle violations within 1 minute close the socket (§10, §13 L4). */
const THROTTLE_VIOLATIONS_TO_CLOSE = 3;
export const LINK_SOCKET_REPLACED_CLOSE_CODE = 4001;
/** Bounded inbound frame queue capacity before pausing socket reads (H5). */
export const LINK_INBOUND_QUEUE_CAPACITY = 64;
/** Time an inbound queue may stay full or an outbound buffer > 1 MiB without progress before closing 1008 (H5). */
export const LINK_INBOUND_BACKPRESSURE_TIMEOUT_MS = LINK_BACKPRESSURE_TIMEOUT_MS;
/** Idle silence before sending a keepalive `ping` (below Cloudflare's 100 s idle WS timeout and 3x `pingIntervalMs`). */
export const LINK_DEFAULT_KEEPALIVE_INTERVAL_MS = 30_000;
/** Time to wait for a `pong` (or any valid inbound frame) after a keepalive `ping` before closing a zombie socket. */
export const LINK_DEFAULT_KEEPALIVE_TIMEOUT_MS = 10_000;

let nextSessionId = 1;

/**
 * Enforces `LINK_LIMITS.socketsPerLink = 1` (§10): registering a new connection for a link
 * immediately replaces and closes any older connection, preventing stale close callbacks
 * from clobbering the replacement.
 */
export class LinkSocketRegistry {
  private readonly active = new Map<string, LinkSocketSessionHandle>();

  replace(linkId: string, next: LinkSocketSessionHandle): Effect.Effect<void> {
    const previous = this.active.get(linkId);
    this.active.set(linkId, next);
    if (previous && previous.id !== next.id) {
      return previous
        .close(LINK_SOCKET_REPLACED_CLOSE_CODE, "Replaced by a new connection")
        .pipe(Effect.catchCause(() => Effect.void));
    }
    return Effect.void;
  }

  get(linkId: string): LinkSocketSessionHandle | undefined {
    return this.active.get(linkId);
  }

  removeIfCurrent(linkId: string, handle: LinkSocketSessionHandle): boolean {
    const current = this.active.get(linkId);
    if (current && current.id === handle.id) {
      this.active.delete(linkId);
      return true;
    }
    return false;
  }

  closeAll(code = 1000, reason = "Shutdown"): Effect.Effect<void> {
    const handles = [...this.active.values()];
    this.active.clear();
    return Effect.forEach(
      handles,
      (handle) => handle.close(code, reason).pipe(Effect.catchCause(() => Effect.void)),
      { discard: true },
    );
  }
}

export interface LinkSocketCallbacks {
  readonly onWelcome?: (
    frame: Extract<LinkFrame, { readonly t: "welcome" }>,
  ) => Effect.Effect<void>;
  readonly onHello?: (frame: Extract<LinkFrame, { readonly t: "hello" }>) => Effect.Effect<void>;
  readonly onApproved?: () => Effect.Effect<void>;
  readonly onFacts?: (facts: LinkFactsFrame, phase: "pending" | "active") => Effect.Effect<void>;
  readonly onMessage?: (frame: LinkMsgFrame) => Effect.Effect<LinkMessageDisposition>;
  readonly onAck?: (id: string, status: LinkAckStatus) => Effect.Effect<void>;
  readonly onRefused?: (id: string | undefined, reason: LinkRefusedReason) => Effect.Effect<void>;
  readonly onFileRequest?: (frame: LinkFileFrame) => Effect.Effect<LinkFileResponsePayload>;
  readonly onFileResponse?: (id: string, response: LinkFileResponsePayload) => Effect.Effect<void>;
  readonly onUnlink?: (reason: string | undefined) => Effect.Effect<void>;
  readonly onActivity?: () => Effect.Effect<void>;
}

export interface RunLinkSocketSessionOptions {
  readonly linkId: string;
  readonly role: LinkSessionRole;
  readonly socket: LinkWireSocket;
  readonly registry: LinkSocketRegistry;
  readonly getLinkState: () => LinkSessionState;
  readonly hasPendingPeerFacts?: () => boolean;
  readonly lookupSeenMessage: (id: string) => LinkAckStatus | undefined;
  readonly recordSeenMessage: (
    id: string,
    status: LinkAckStatus,
    nowMs: number,
  ) => Effect.Effect<void | boolean>;
  readonly checkMessageRate: (nowMs: number) => boolean | Effect.Effect<boolean>;
  readonly checkFileOpRate: (nowMs: number) => boolean | Effect.Effect<boolean>;
  readonly callbacks: LinkSocketCallbacks;
  readonly onRegistered?: (handle: LinkSocketSessionHandle) => Effect.Effect<void>;
  readonly inboundQueueCapacity?: number;
  readonly backpressureTimeoutMs?: number;
  readonly outboundHighWaterBytes?: number;
  /** When set (> 0), sends `ping` after this much inbound silence and closes half-open sockets if unanswered. */
  readonly keepaliveIntervalMs?: number;
  /** Time to wait for any valid inbound frame after sending a keepalive `ping` (default 10 s). */
  readonly keepaliveTimeoutMs?: number;
}

const evalBool = (result: boolean | Effect.Effect<boolean>): Effect.Effect<boolean> =>
  typeof result === "boolean" ? Effect.succeed(result) : result;

const pruneWindow = (timestamps: Array<number>, nowMs: number, windowMs: number) => {
  const cutoff = nowMs - windowMs;
  let drop = 0;
  while (drop < timestamps.length && timestamps[drop]! <= cutoff) drop += 1;
  if (drop > 0) timestamps.splice(0, drop);
};

/**
 * Runs one bidirectional `sshcode-link/1` socket session until closed.
 * Enforces all §10 receiver limits and security invariants:
 * - bounded inbound queue with socket pause/resume and 10 s backpressure close (1008)
 * - outbound `bufferedAmount` check (> 1 MiB pauses sending, closes 1008 after 10 s without progress)
 * - single role-by-frame-by-state policy table (`LINK_FRAME_POLICY`, C1)
 * - 200 KiB frame size, UTF-8 text only (binary counts as malformed)
 * - 20 frames/s (unknown frames included) -> close 1008
 * - 10 malformed known frames/min -> close 1008
 * - unknown frame types and unknown fields ignored without counting as malformed
 * - `facts`: 1/2s and 1 total while pending across reconnects (repeated violations close 1008)
 * - `ping`: 1/10s (repeated violations close 1008)
 * - `msg`/`ack`: replay-safe dedupe before delivery, persisted atomically with counters before `ack`
 * - `file`/`file-res`: concurrency (4), rate (60/min, 1200/day), timeout (20s)
 */
export const runLinkSocketSession = (
  options: RunLinkSocketSessionOptions,
): Effect.Effect<{ readonly closeCode: number; readonly closeReason: string }> =>
  Effect.scoped(
    Effect.gen(function* () {
      const id = nextSessionId++;
      const inboundCap = options.inboundQueueCapacity ?? LINK_INBOUND_QUEUE_CAPACITY;
      const backpressureTimeoutMs =
        options.backpressureTimeoutMs ?? LINK_INBOUND_BACKPRESSURE_TIMEOUT_MS;
      const outboundHighWaterBytes =
        options.outboundHighWaterBytes ?? LINK_OUTBOUND_BUFFER_HIGH_WATER_BYTES;
      const keepaliveIntervalMs = options.keepaliveIntervalMs;
      const keepaliveTimeoutMs = options.keepaliveTimeoutMs ?? LINK_DEFAULT_KEEPALIVE_TIMEOUT_MS;

      const pendingFrames: Array<{
        readonly data: string | Uint8Array;
        readonly isBinary: boolean;
      }> = [];
      const wakeup = yield* Queue.sliding<void>(1);
      const backpressureTrigger = yield* Queue.sliding<void>(1);
      const inboundActivity = yield* Queue.sliding<void>(1);
      const closedDeferred = yield* Deferred.make<{
        readonly closeCode: number;
        readonly closeReason: string;
      }>();
      const forceAbort = yield* Deferred.make<void>();
      const fileOpFibers = yield* FiberSet.make();

      let closed = false;
      const isClosed = () => closed;
      let inboundPaused = false;
      let inboundOverflow = false;
      let currentDrained: Deferred.Deferred<void> | undefined;
      let closeResult: { readonly closeCode: number; readonly closeReason: string } | undefined;
      let lastInboundAt = yield* Clock.currentTimeMillis;
      let inboundSeq = 0;
      const getInboundSeq = () => inboundSeq;

      const notifyDrained = () => {
        if (currentDrained !== undefined) {
          const d = currentDrained;
          currentDrained = undefined;
          Deferred.doneUnsafe(d, Exit.succeed(undefined));
        }
      };

      const closeLocal = (code = 1000, reason = ""): Effect.Effect<void> =>
        Effect.gen(function* () {
          pendingFrames.length = 0;
          if (closed) return;
          closed = true;
          closeResult = { closeCode: code, closeReason: reason };
          notifyDrained();
          yield* Deferred.succeed(closedDeferred, closeResult);
          Queue.offerUnsafe(wakeup, undefined);
          Queue.offerUnsafe(backpressureTrigger, undefined);
          Queue.offerUnsafe(inboundActivity, undefined);
          yield* options.socket.close(code, reason).pipe(Effect.catchCause(() => Effect.void));
        });

      const sendFrame = (frame: LinkFrame): Effect.Effect<void, LinkSocketSendError> =>
        Effect.gen(function* () {
          if (closed || !options.socket.isOpen()) {
            return yield* Effect.fail(
              new LinkSocketSendError({ message: "Link socket is closed" }),
            );
          }
          // §H5: Check outbound bufferedAmount; above 1 MiB stop sending and close 1008 after 10 s without progress.
          const readBuffered = options.socket.bufferedAmount;
          if (readBuffered !== undefined && readBuffered() > outboundHighWaterBytes) {
            let lastBuffered = readBuffered();
            let lastProgressAt = yield* Clock.currentTimeMillis;
            while (
              !isClosed() &&
              options.socket.isOpen() &&
              readBuffered() > outboundHighWaterBytes
            ) {
              const nowMs = yield* Clock.currentTimeMillis;
              const currentBuffered = readBuffered();
              if (currentBuffered < lastBuffered) {
                lastBuffered = currentBuffered;
                lastProgressAt = nowMs;
              } else if (nowMs - lastProgressAt >= backpressureTimeoutMs) {
                yield* closeLocal(1008, "Outbound buffer backpressure timeout");
                return yield* Effect.fail(
                  new LinkSocketSendError({ message: "Outbound buffer backpressure timeout" }),
                );
              }
              yield* Effect.raceFirst(
                Effect.sleep(Duration.millis(BACKPRESSURE_POLL_MS)),
                Deferred.await(closedDeferred).pipe(Effect.asVoid),
              );
            }
            if (closed || !options.socket.isOpen()) {
              return yield* Effect.fail(
                new LinkSocketSendError({ message: "Link socket is closed" }),
              );
            }
          }
          const encoded = yield* encodeLinkFrame(frame).pipe(
            Effect.mapError(
              () => new LinkSocketSendError({ message: "Failed to encode link frame" }),
            ),
          );
          yield* options.socket.send(encoded);
        });

      const sendBestEffort = (frame: LinkFrame) =>
        sendFrame(frame).pipe(Effect.catchCause(() => Effect.void));

      const handle: LinkSocketSessionHandle = {
        id,
        linkId: options.linkId,
        sendFrame,
        close: closeLocal,
        isOpen: () => !closed && options.socket.isOpen(),
      };

      const backpressureMonitor = Effect.gen(function* () {
        while (!isClosed()) {
          yield* Queue.take(backpressureTrigger);
          if (isClosed()) break;
          if (inboundOverflow) {
            yield* closeLocal(1008, "Inbound frame queue overflow");
            yield* Deferred.succeed(forceAbort, undefined);
            break;
          }
          while (!isClosed() && pendingFrames.length >= inboundCap) {
            const drained = yield* Deferred.make<void>();
            currentDrained = drained;
            if (isClosed() || pendingFrames.length < inboundCap) {
              notifyDrained();
              break;
            }
            const outcome = yield* Effect.raceFirst(
              Effect.sleep(Duration.millis(backpressureTimeoutMs)).pipe(
                Effect.as("timeout" as const),
              ),
              Effect.raceFirst(
                Deferred.await(drained).pipe(Effect.as("drained" as const)),
                Deferred.await(closedDeferred).pipe(Effect.as("closed" as const)),
              ),
            );
            if (currentDrained === drained) currentDrained = undefined;
            if (outcome === "timeout" && !isClosed() && pendingFrames.length >= inboundCap) {
              yield* closeLocal(1008, "Inbound queue backpressure timeout");
              yield* Deferred.succeed(forceAbort, undefined);
              return;
            }
          }
        }
      });

      yield* Effect.forkScoped(backpressureMonitor);

      options.socket.onMessage((data, isBinary) => {
        if (closed) return;
        if (pendingFrames.length >= inboundCap) {
          inboundOverflow = true;
          options.socket.pause?.();
          Queue.offerUnsafe(backpressureTrigger, undefined);
          return;
        }
        pendingFrames.push({ data, isBinary });
        if (pendingFrames.length >= inboundCap && !inboundPaused) {
          inboundPaused = true;
          options.socket.pause?.();
          Queue.offerUnsafe(backpressureTrigger, undefined);
        }
        Queue.offerUnsafe(wakeup, undefined);
      });

      options.socket.onClose((code, reason) => {
        if (closed) return;
        closed = true;
        closeResult = { closeCode: code, closeReason: reason };
        notifyDrained();
        Deferred.doneUnsafe(closedDeferred, Exit.succeed(closeResult));
        Queue.offerUnsafe(wakeup, undefined);
        Queue.offerUnsafe(backpressureTrigger, undefined);
        Queue.offerUnsafe(inboundActivity, undefined);
      });

      yield* options.registry.replace(options.linkId, handle);
      if (options.onRegistered) {
        yield* options.onRegistered(handle);
      }

      if (keepaliveIntervalMs !== undefined && keepaliveIntervalMs > 0) {
        let pingSeq = 0;
        const keepaliveLoop = Effect.gen(function* () {
          while (!isClosed()) {
            const nowMs = yield* Clock.currentTimeMillis;
            const waitMs = keepaliveIntervalMs - (nowMs - lastInboundAt);
            if (waitMs > 0) {
              const outcome = yield* Effect.raceFirst(
                Effect.sleep(Duration.millis(waitMs)).pipe(Effect.as("idle" as const)),
                Deferred.await(closedDeferred).pipe(Effect.as("closed" as const)),
              );
              if (outcome === "closed" || isClosed()) break;
              continue;
            }
            const linkState = options.getLinkState();
            if (linkState !== "pending" && linkState !== "active") break;
            const seqBeforePing = getInboundSeq();
            const pingSentAt = yield* Clock.currentTimeMillis;
            pingSeq += 1;
            const sent = yield* sendFrame({ t: "ping", n: pingSeq }).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            );
            if (!sent) {
              yield* closeLocal(1001, "Keepalive send failed");
              yield* Deferred.succeed(forceAbort, undefined);
              break;
            }
            const deadline = pingSentAt + keepaliveTimeoutMs;
            while (!isClosed() && getInboundSeq() === seqBeforePing) {
              const remainingMs = deadline - (yield* Clock.currentTimeMillis);
              if (remainingMs <= 0) break;
              const outcome = yield* Effect.raceFirst(
                Queue.take(inboundActivity).pipe(Effect.as("activity" as const)),
                Effect.raceFirst(
                  Effect.sleep(Duration.millis(remainingMs)).pipe(Effect.as("timeout" as const)),
                  Deferred.await(closedDeferred).pipe(Effect.as("closed" as const)),
                ),
              );
              if (outcome === "closed" || outcome === "timeout" || isClosed()) break;
            }
            if (!isClosed() && getInboundSeq() === seqBeforePing) {
              yield* closeLocal(1001, "Keepalive timeout");
              yield* Deferred.succeed(forceAbort, undefined);
              break;
            }
          }
        }).pipe(Effect.catchCause(() => Effect.void));
        yield* Effect.forkScoped(keepaliveLoop);
      }

      const frameTimestamps: Array<number> = [];
      const malformedTimestamps: Array<number> = [];
      const factsViolationTimestamps: Array<number> = [];
      const pingViolationTimestamps: Array<number> = [];
      let lastFactsAt: number | undefined;
      let pendingFactsAccepted = 0;
      let lastPingAt: number | undefined;
      let inFlightFileOps = 0;
      let helloReceived = false;
      let welcomeReceived = false;

      const recordMalformedAndCheck = (nowMs: number): boolean => {
        pruneWindow(malformedTimestamps, nowMs, MINUTE_WINDOW_MS);
        malformedTimestamps.push(nowMs);
        return malformedTimestamps.length >= LINK_LIMITS.malformedFramesPerMinute;
      };

      const processLoop = Effect.gen(function* () {
        while (true) {
          while (pendingFrames.length === 0 && !isClosed()) {
            yield* Queue.take(wakeup);
          }
          if (options.registry.get(options.linkId)?.id !== id) break;
          const item = pendingFrames.shift();
          if (!item) break;
          if (inboundPaused && pendingFrames.length < inboundCap) {
            inboundPaused = false;
            notifyDrained();
            options.socket.resume?.();
          }

          const nowMs = yield* Clock.currentTimeMillis;

          // 1. Total frame rate limit (20/s; unknown and malformed frames all count).
          pruneWindow(frameTimestamps, nowMs, FRAME_WINDOW_MS);
          frameTimestamps.push(nowMs);
          if (frameTimestamps.length > LINK_LIMITS.framesPerSecond) {
            yield* closeLocal(1008, "Frame rate limit exceeded");
            break;
          }

          // 2. Wire format is JSON text frames only; binary frames count as malformed.
          if (item.isBinary || typeof item.data !== "string") {
            if (recordMalformedAndCheck(nowMs)) {
              yield* closeLocal(1008, "Too many malformed frames");
              break;
            }
            continue;
          }

          // 3. L2 frame validator.
          const verdict = decodeLinkFrame(item.data);
          // A peer can close immediately after sending unlink. Honor that terminal frame
          // from the bounded queue, with the same validation and role/state policy.
          if (isClosed() && (verdict.kind !== "frame" || verdict.frame.t !== "unlink")) continue;
          if (verdict.kind === "ignored") {
            // Unknown frame type: ignored, never counts as malformed, still counted for rate/size.
            continue;
          }
          if (verdict.kind === "rejected") {
            if (verdict.reason === "size") {
              if (verdict.id !== undefined) {
                yield* sendBestEffort({ t: "refused", id: verdict.id, reason: "size" });
                continue;
              }
              yield* sendBestEffort({ t: "refused", reason: "size" });
              yield* closeLocal(1009, "Frame too large");
              break;
            }
            if (verdict.reason === "version") {
              yield* sendBestEffort({ t: "refused", reason: "version" });
              if (options.callbacks.onRefused) {
                yield* options.callbacks.onRefused(undefined, "version");
              }
              yield* closeLocal(1008, "Incompatible protocol version");
              break;
            }
            if (recordMalformedAndCheck(nowMs)) {
              yield* closeLocal(1008, "Too many malformed frames");
              break;
            }
            continue;
          }

          const frame = verdict.frame;
          const linkState = options.getLinkState();

          // 4. Single role-by-frame-by-state policy check (C1) BEFORE any state mutation or activity update.
          const policyDecision = evaluateLinkFramePolicy(frame, options.role, linkState);
          if (policyDecision === "malformed") {
            if (recordMalformedAndCheck(nowMs)) {
              yield* closeLocal(1008, "Too many malformed frames");
              break;
            }
            continue;
          }
          if (policyDecision === "refuse-policy-and-malformed") {
            if (frame.t === "msg") {
              yield* sendBestEffort({ t: "refused", id: frame.id, reason: "policy" });
            } else if (frame.t === "file") {
              yield* sendBestEffort({ t: "file-res", id: frame.id, ok: false, error: "policy" });
            }
            if (recordMalformedAndCheck(nowMs)) {
              yield* closeLocal(1008, "Too many malformed frames");
              break;
            }
            continue;
          }

          // Duplicate handshake frames on the same socket session count as malformed.
          if (frame.t === "hello") {
            if (helloReceived) {
              if (recordMalformedAndCheck(nowMs)) {
                yield* closeLocal(1008, "Too many malformed frames");
                break;
              }
              continue;
            }
            helloReceived = true;
          } else if (frame.t === "welcome") {
            if (welcomeReceived) {
              if (recordMalformedAndCheck(nowMs)) {
                yield* closeLocal(1008, "Too many malformed frames");
                break;
              }
              continue;
            }
            welcomeReceived = true;
          }

          lastInboundAt = nowMs;
          inboundSeq += 1;
          Queue.offerUnsafe(inboundActivity, undefined);

          if (options.callbacks.onActivity) {
            yield* options.callbacks.onActivity().pipe(Effect.catchCause(() => Effect.void));
          }

          switch (frame.t) {
            case "hello": {
              if (options.callbacks.onHello) yield* options.callbacks.onHello(frame);
              break;
            }
            case "welcome": {
              if (options.callbacks.onWelcome) yield* options.callbacks.onWelcome(frame);
              break;
            }
            case "approved": {
              if (options.callbacks.onApproved) yield* options.callbacks.onApproved();
              break;
            }
            case "facts": {
              if (linkState === "pending") {
                const alreadyHavePendingFacts =
                  pendingFactsAccepted >= LINK_LIMITS.factsWhilePending ||
                  options.hasPendingPeerFacts?.() === true;
                if (alreadyHavePendingFacts) {
                  // Pending device cannot change the approval card's facts, even after reconnect (§6.1, §10, M3).
                  // While pending, one `facts` per interval is all it may send: more is malformed (H2).
                  if (
                    lastFactsAt !== undefined &&
                    nowMs - lastFactsAt < LINK_LIMITS.factsIntervalMs
                  ) {
                    if (recordMalformedAndCheck(nowMs)) {
                      yield* closeLocal(1008, "Too many malformed frames");
                      break;
                    }
                  } else {
                    lastFactsAt = nowMs;
                  }
                  break;
                }
                lastFactsAt = nowMs;
                pendingFactsAccepted += 1;
                if (options.callbacks.onFacts) yield* options.callbacks.onFacts(frame, "pending");
                break;
              }
              if (lastFactsAt !== undefined && nowMs - lastFactsAt < LINK_LIMITS.factsIntervalMs) {
                pruneWindow(factsViolationTimestamps, nowMs, MINUTE_WINDOW_MS);
                factsViolationTimestamps.push(nowMs);
                if (factsViolationTimestamps.length >= THROTTLE_VIOLATIONS_TO_CLOSE) {
                  yield* closeLocal(1008, "Facts rate limit exceeded");
                  break;
                }
                break;
              }
              lastFactsAt = nowMs;
              if (linkState === "active" && options.callbacks.onFacts) {
                yield* options.callbacks.onFacts(frame, "active");
              }
              break;
            }
            case "ping": {
              if (lastPingAt !== undefined && nowMs - lastPingAt < LINK_LIMITS.pingIntervalMs) {
                pruneWindow(pingViolationTimestamps, nowMs, MINUTE_WINDOW_MS);
                pingViolationTimestamps.push(nowMs);
                if (pingViolationTimestamps.length >= THROTTLE_VIOLATIONS_TO_CLOSE) {
                  yield* closeLocal(1008, "Ping rate limit exceeded");
                  break;
                }
                break;
              }
              lastPingAt = nowMs;
              yield* sendBestEffort({ t: "pong", n: frame.n });
              break;
            }
            case "pong": {
              break;
            }
            case "msg": {
              // Replay-safe dedupe FIRST: never deliver a duplicate, always re-ack.
              const alreadySeen = options.lookupSeenMessage(frame.id);
              if (alreadySeen !== undefined) {
                yield* sendBestEffort({ t: "ack", id: frame.id, status: alreadySeen });
                break;
              }
              if (!(yield* evalBool(options.checkMessageRate(nowMs)))) {
                yield* sendBestEffort({ t: "refused", id: frame.id, reason: "rate" });
                break;
              }
              if (!options.callbacks.onMessage) {
                yield* sendBestEffort({ t: "refused", id: frame.id, reason: "policy" });
                break;
              }
              const disposition = yield* options.callbacks.onMessage(frame);
              if (typeof disposition === "string") {
                // Persist dedupe record + rate counters atomically BEFORE sending ack.
                const recorded = yield* options
                  .recordSeenMessage(frame.id, disposition, nowMs)
                  .pipe(Effect.catchCause(() => Effect.succeed(false)));
                if (recorded === false) {
                  yield* sendBestEffort({ t: "refused", id: frame.id, reason: "busy" });
                  break;
                }
                yield* sendBestEffort({ t: "ack", id: frame.id, status: disposition });
              } else {
                yield* sendBestEffort({
                  t: "refused",
                  id: frame.id,
                  reason: disposition.refused,
                });
              }
              break;
            }
            case "ack": {
              if (options.callbacks.onAck) yield* options.callbacks.onAck(frame.id, frame.status);
              break;
            }
            case "refused": {
              if (options.callbacks.onRefused) {
                yield* options.callbacks.onRefused(frame.id, frame.reason);
              }
              if (frame.reason === "version") {
                yield* closeLocal(1008, "Incompatible protocol version");
              } else if (frame.reason === "ended") {
                yield* closeLocal(1000, "Link ended");
              }
              break;
            }
            case "file": {
              if (
                inFlightFileOps >= LINK_LIMITS.fileOpsConcurrent ||
                !(yield* evalBool(options.checkFileOpRate(nowMs)))
              ) {
                yield* sendBestEffort({
                  t: "file-res",
                  id: frame.id,
                  ok: false,
                  error: "rate_limited",
                });
                break;
              }
              const fileHandler = options.callbacks.onFileRequest;
              if (!fileHandler) {
                yield* sendBestEffort({ t: "file-res", id: frame.id, ok: false, error: "policy" });
                break;
              }
              inFlightFileOps += 1;
              yield* FiberSet.run(fileOpFibers)(
                fileHandler(frame).pipe(
                  Effect.timeoutOption(Duration.millis(LINK_LIMITS.fileOpTimeoutMs)),
                  Effect.map((opt): LinkFileResponsePayload =>
                    opt._tag === "Some" ? opt.value : { ok: false, error: "offline" },
                  ),
                  Effect.catchCause(() =>
                    Effect.succeed<LinkFileResponsePayload>({ ok: false, error: "invalid" }),
                  ),
                  Effect.flatMap((response) =>
                    sendBestEffort(
                      response.ok
                        ? { t: "file-res", id: frame.id, ok: true, result: response.result }
                        : { t: "file-res", id: frame.id, ok: false, error: response.error },
                    ),
                  ),
                  Effect.ensuring(
                    Effect.sync(() => {
                      inFlightFileOps = Math.max(0, inFlightFileOps - 1);
                    }),
                  ),
                ),
              );
              break;
            }
            case "file-res": {
              if (options.callbacks.onFileResponse) {
                yield* options.callbacks.onFileResponse(
                  frame.id,
                  frame.ok ? { ok: true, result: frame.result } : { ok: false, error: frame.error },
                );
              }
              break;
            }
            case "unlink": {
              if (options.callbacks.onUnlink) yield* options.callbacks.onUnlink(frame.reason);
              yield* closeLocal(1000, "Unlinked");
              break;
            }
          }
        }
      });

      yield* Effect.raceFirst(processLoop, Deferred.await(forceAbort)).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            options.registry.removeIfCurrent(options.linkId, handle);
            if (!closed) {
              yield* closeLocal(1000, "Session ended");
            }
          }),
        ),
      );

      return yield* Deferred.await(closedDeferred);
    }),
  );
