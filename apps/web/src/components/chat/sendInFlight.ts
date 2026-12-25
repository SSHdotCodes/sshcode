import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "@t3tools/client-runtime/rpc";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { CommandId, MessageId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

export type SendConnection = Pick<SupervisorConnectionState, "phase" | "generation">;

/**
 * A chat's send in progress. Its identity is the claim, so a send only ever releases its own.
 * `generation` is the connection session it dispatches on, or null while it waits for one.
 */
export interface SendInFlight {
  generation: number | null;
  readonly deadlineMs: number;
}

export interface SendInFlightRef {
  current: SendInFlight | null;
}

/** The session a send started now would use: only a connected supervisor has one. */
export function connectedGeneration(connection: SendConnection | null): number | null {
  return connection?.phase === "connected" ? connection.generation : null;
}

export function claimSendInFlight(
  ref: SendInFlightRef,
  connection: SendConnection | null,
): SendInFlight {
  const claim: SendInFlight = {
    generation: connectedGeneration(connection),
    deadlineMs: Date.now() + SEND_DEADLINE_MS,
  };
  ref.current = claim;
  return claim;
}

export function releaseSendInFlight(ref: SendInFlightRef, claim: SendInFlight): void {
  if (ref.current === claim) ref.current = null;
}

/**
 * Whether a send still holds its chat's composer. A send waits through a dropped socket for the
 * session that replaces it, but once a newer session is up the marker from before the reconnect
 * no longer counts: that send resolves on its own and must not block the next one.
 */
export function sendInFlightBlocks(
  send: SendInFlight | null,
  connection: SendConnection | null,
  nowMs: number = Date.now(),
): boolean {
  if (send === null) return false;
  // A send whose step never settled must not lock the chat until the window reloads.
  if (nowMs > send.deadlineMs + SEND_STUCK_GRACE_MS) return false;
  if (send.generation === null || connection === null) return true;
  return connection.phase !== "connected" || connection.generation === send.generation;
}

/**
 * How long a send may stay unanswered after a newer session connects. The client runtime
 * resends it there with the same command id and allows a minute for the answer.
 */
export const SEND_AFTER_RECONNECT_GRACE_MS = 65_000;
export const SEND_DEADLINE_MS = 180_000;
/** Past its deadline plus this margin, nothing about a send can still hold the composer. */
export const SEND_STUCK_GRACE_MS = 30_000;

/**
 * A local dispatch the server never confirmed, that no send still owns, and that is older than
 * any send could take. In a chat whose run never ends, only the server confirming that exact
 * message clears the dispatch, so one send that stalled before reaching the server would
 * otherwise refuse every later send until a reload.
 */
export function localDispatchIsAbandoned(
  startedAt: string | null,
  sendBlocks: boolean,
  nowMs: number = Date.now(),
): boolean {
  if (startedAt === null || sendBlocks) return false;
  const started = Date.parse(startedAt);
  return Number.isFinite(started) && nowMs - started > SEND_DEADLINE_MS + SEND_STUCK_GRACE_MS;
}

/**
 * A send shares one deadline across its steps, even if no session ever connects. A replacement
 * session can end the wait sooner, once it has been up long enough to confirm the resend.
 */
export function settleWithinSession<A>(
  step: Promise<AtomCommandResult<A, unknown>>,
  input: {
    readonly send: SendInFlight;
    readonly readConnection: () => SendConnection | null;
    readonly subscribe: (onChange: () => void) => () => void;
    readonly graceMs?: number;
  },
): Promise<AtomCommandResult<A, unknown>> {
  return new Promise((resolve) => {
    let settled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let timerDeadlineMs: number | undefined;
    let remainingGraceMs = input.graceMs ?? SEND_AFTER_RECONNECT_GRACE_MS;
    let unsubscribe: (() => void) | undefined;
    const finish = (result: AtomCommandResult<A, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      unsubscribe?.();
      resolve(result);
    };
    const deadlineTimer = setTimeout(
      () => finish(AsyncResult.failure(Cause.fail(new SendTimeoutError()))),
      Math.max(0, input.send.deadlineMs - Date.now()),
    );
    const check = () => {
      if (settled) return;
      if (sendInFlightBlocks(input.send, input.readConnection())) {
        // Only connected time counts: a dropped replacement session pauses the window.
        if (reconnectTimer !== undefined) {
          remainingGraceMs = Math.max(0, (timerDeadlineMs ?? Date.now()) - Date.now());
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
          timerDeadlineMs = undefined;
        }
        return;
      }
      if (reconnectTimer !== undefined) return;
      timerDeadlineMs = Date.now() + remainingGraceMs;
      reconnectTimer = setTimeout(
        () => finish(AsyncResult.failure(Cause.interrupt())),
        remainingGraceMs,
      );
    };
    step.then(finish, (defect: unknown) => finish(AsyncResult.failure(Cause.die(defect))));
    unsubscribe = input.subscribe(check);
    check();
  });
}

/** A step before a send claims its chat, failing with `SendTimeoutError` if it outlasts `timeoutMs`. */
export function settleWithin<A>(
  step: Promise<AtomCommandResult<A, unknown>>,
  timeoutMs: number,
): Promise<AtomCommandResult<A, unknown>> {
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve(AsyncResult.failure(Cause.fail(new SendTimeoutError()))),
      timeoutMs,
    );
    const finish = (result: AtomCommandResult<A, unknown>) => {
      clearTimeout(timer);
      resolve(result);
    };
    step.then(finish, (defect: unknown) => finish(AsyncResult.failure(Cause.die(defect))));
  });
}

export class SendTimeoutError extends Error {
  /** By which `sendOnce` knows that it may have arrived all the same. */
  readonly _tag = "SendTimeoutError";
  constructor() {
    super("The send did not finish within 3 minutes.");
  }
}

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The server may have the message: the socket dropped, or no answer came before the deadline. */
export function isUnconfirmedSendFailure(result: AtomCommandResult<unknown, unknown>): boolean {
  if (result._tag !== "Failure") return false;
  if (Cause.hasInterruptsOnly(result.cause)) return true;
  const error = Cause.squash(result.cause);
  return error instanceof SendTimeoutError || isRpcClientError(error) || isUnavailable(error);
}

/**
 * A send whose delivery was never confirmed, kept with the draft it was restored to. Sending
 * that same draft again reuses both ids, so a server that already has it answers from its
 * command receipt instead of adding the message twice.
 */
export interface UnconfirmedSend {
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly draftFingerprint: string;
}

export function idsForSend(
  unconfirmed: UnconfirmedSend | null,
  draftFingerprint: string,
  fresh: () => { readonly commandId: CommandId; readonly messageId: MessageId },
): { readonly commandId: CommandId; readonly messageId: MessageId } {
  return unconfirmed !== null && unconfirmed.draftFingerprint === draftFingerprint
    ? { commandId: unconfirmed.commandId, messageId: unconfirmed.messageId }
    : fresh();
}

/** One "may not have been sent" notice per chat; the next send from that chat replaces it. */
export const unconfirmedSendToastId = (routeThreadKey: string) =>
  `chat-send-unconfirmed:${routeThreadKey}`;
