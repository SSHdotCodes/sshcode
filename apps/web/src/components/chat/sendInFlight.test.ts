import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { CommandId, EnvironmentId, MessageId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  SEND_AFTER_RECONNECT_GRACE_MS,
  SEND_DEADLINE_MS,
  SEND_STUCK_GRACE_MS,
  SendTimeoutError,
  claimSendInFlight,
  connectedGeneration,
  idsForSend,
  isUnconfirmedSendFailure,
  localDispatchIsAbandoned,
  releaseSendInFlight,
  sendInFlightBlocks,
  settleWithin,
  settleWithinSession,
  type SendConnection,
  type SendInFlightRef,
} from "./sendInFlight";

/** The environment's supervisor state as the chat reads it, with its change notifications. */
function connectionSource(initial: SendConnection) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    listeners,
    read: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: SendConnection) => {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

function deferredResult<A>() {
  let resolve!: (result: AtomCommandResult<A, unknown>) => void;
  let reject!: (defect: unknown) => void;
  const promise = new Promise<AtomCommandResult<A, unknown>>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a send interrupted by a server restart", () => {
  it("stops holding the composer once a new session is up, and ends unconfirmed", async () => {
    const connection = connectionSource({ phase: "connected", generation: 1 });
    const ref: SendInFlightRef = { current: null };
    const send = claimSendInFlight(ref, connection.read());
    // The dispatch never answers: its socket went away with the server.
    const dispatch = deferredResult<{ readonly sequence: number }>();
    let result: AtomCommandResult<{ readonly sequence: number }, unknown> | undefined;
    void settleWithinSession(dispatch.promise, {
      send,
      readConnection: connection.read,
      subscribe: connection.subscribe,
    }).then((settled) => {
      result = settled;
    });

    expect(sendInFlightBlocks(ref.current, connection.read())).toBe(true);
    // While the server restarts the send waits for the session that replaces it.
    connection.set({ phase: "backoff", generation: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendInFlightBlocks(ref.current, connection.read())).toBe(true);
    expect(result).toBeUndefined();

    connection.set({ phase: "connected", generation: 2 });
    // The marker from before the reconnect no longer counts...
    expect(sendInFlightBlocks(ref.current, connection.read())).toBe(false);
    // ...and the send ends within the resend's window, as a failure that offers Retry.
    await vi.advanceTimersByTimeAsync(SEND_AFTER_RECONNECT_GRACE_MS - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBeDefined();
    expect(isUnconfirmedSendFailure(result!)).toBe(true);
    expect(connection.listeners.size).toBe(0);
  });

  it("counts only connected time toward the post-reconnect grace window", async () => {
    const connection = connectionSource({ phase: "connected", generation: 1 });
    const ref: SendInFlightRef = { current: null };
    const send = claimSendInFlight(ref, connection.read());
    const dispatch = deferredResult<{ readonly sequence: number }>();
    let result: AtomCommandResult<{ readonly sequence: number }, unknown> | undefined;
    void settleWithinSession(dispatch.promise, {
      send,
      readConnection: connection.read,
      subscribe: connection.subscribe,
    }).then((settled) => {
      result = settled;
    });

    connection.set({ phase: "backoff", generation: 1 });
    connection.set({ phase: "connected", generation: 2 });
    await vi.advanceTimersByTimeAsync(1_000);
    connection.set({ phase: "backoff", generation: 2 });

    // Disconnected time does not consume the resend window.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(result).toBeUndefined();

    connection.set({ phase: "connected", generation: 3 });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_RECONNECT_GRACE_MS - 1_000 - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBeDefined();
    expect(isUnconfirmedSendFailure(result!)).toBe(true);
  });

  it("confirms a send the new session answers", async () => {
    const connection = connectionSource({ phase: "connected", generation: 4 });
    const ref: SendInFlightRef = { current: null };
    const send = claimSendInFlight(ref, connection.read());
    const dispatch = deferredResult<{ readonly sequence: number }>();
    const settled = settleWithinSession(dispatch.promise, {
      send,
      readConnection: connection.read,
      subscribe: connection.subscribe,
    });

    connection.set({ phase: "connecting", generation: 4 });
    connection.set({ phase: "connected", generation: 5 });
    await vi.advanceTimersByTimeAsync(2_000);
    // The client runtime resent it with the same command id; the server answered.
    dispatch.resolve(AsyncResult.success({ sequence: 9 }));

    expect(await settled).toEqual(AsyncResult.success({ sequence: 9 }));
    await vi.advanceTimersByTimeAsync(SEND_AFTER_RECONNECT_GRACE_MS);
    expect(connection.listeners.size).toBe(0);
  });

  it("settles a step that throws, so the send that awaited it is released", async () => {
    const connection = connectionSource({ phase: "connected", generation: 1 });
    const ref: SendInFlightRef = { current: null };
    const send = claimSendInFlight(ref, connection.read());
    const step = deferredResult<void>();
    const settled = settleWithinSession(step.promise, {
      send,
      readConnection: connection.read,
      subscribe: connection.subscribe,
    });
    step.reject(new Error("draft store write failed"));

    const result = await settled;
    expect(result._tag).toBe("Failure");
    expect(isUnconfirmedSendFailure(result)).toBe(false);
    releaseSendInFlight(ref, send);
    expect(sendInFlightBlocks(ref.current, connection.read())).toBe(false);
  });

  it.each([{ phase: "connected", generation: 1 }, null] as const)(
    "ends an unanswered send even without a replacement session (%j)",
    async (state) => {
      const ref: SendInFlightRef = { current: null };
      const send = claimSendInFlight(ref, state);
      const step = deferredResult<void>();
      const unsubscribe = vi.fn();
      const completed = vi.fn();
      void settleWithinSession(step.promise, {
        send,
        readConnection: () => state,
        subscribe: () => unsubscribe,
      }).then((result) => {
        releaseSendInFlight(ref, send);
        completed(result);
      });

      await vi.advanceTimersByTimeAsync(SEND_DEADLINE_MS - 1);
      expect(sendInFlightBlocks(ref.current, state)).toBe(true);
      expect(completed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const timeout = AsyncResult.failure(Cause.fail(new SendTimeoutError()));
      expect(completed).toHaveBeenCalledExactlyOnceWith(timeout);
      expect(isUnconfirmedSendFailure(timeout)).toBe(true);
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(sendInFlightBlocks(ref.current, state)).toBe(false);

      step.resolve(AsyncResult.success(undefined));
      await vi.advanceTimersByTimeAsync(1);
      expect(completed).toHaveBeenCalledOnce();
    },
  );
});

describe("the chat's send marker", () => {
  it("uses the time left on the original send for a later step", async () => {
    const connection = connectionSource({ phase: "connected", generation: 1 });
    const ref: SendInFlightRef = { current: null };
    const send = claimSendInFlight(ref, connection.read());
    const session = { send, readConnection: connection.read, subscribe: connection.subscribe };
    const preparation = deferredResult<void>();
    const prepared = settleWithinSession(preparation.promise, session);
    await vi.advanceTimersByTimeAsync(SEND_DEADLINE_MS - 1);
    preparation.resolve(AsyncResult.success(undefined));
    expect(await prepared).toEqual(AsyncResult.success(undefined));

    const dispatch = settleWithinSession(deferredResult<void>().promise, session);
    await vi.advanceTimersByTimeAsync(1);
    expect(isUnconfirmedSendFailure(await dispatch)).toBe(true);
    expect(connection.listeners.size).toBe(0);
  });

  it("is released only by the send that holds it", () => {
    const connection = connectionSource({ phase: "connected", generation: 1 });
    const ref: SendInFlightRef = { current: null };
    const stale = claimSendInFlight(ref, connection.read());
    connection.set({ phase: "connected", generation: 2 });
    const next = claimSendInFlight(ref, connection.read());

    // The send from before the reconnect finishes late.
    releaseSendInFlight(ref, stale);
    expect(ref.current).toBe(next);
    expect(sendInFlightBlocks(ref.current, connection.read())).toBe(true);
    releaseSendInFlight(ref, next);
    expect(ref.current).toBeNull();
  });

  it("holds the composer while a send waits for its first session, then follows that session", () => {
    const connection = connectionSource({ phase: "backoff", generation: 3 });
    const ref: SendInFlightRef = { current: null };
    const send = claimSendInFlight(ref, connection.read());
    expect(send.generation).toBeNull();

    connection.set({ phase: "connected", generation: 4 });
    expect(sendInFlightBlocks(ref.current, connection.read())).toBe(true);
    send.generation = connectedGeneration(connection.read());
    expect(sendInFlightBlocks(ref.current, connection.read())).toBe(true);

    connection.set({ phase: "connected", generation: 5 });
    expect(sendInFlightBlocks(ref.current, connection.read())).toBe(false);
  });
});

describe("retrying a send that was never confirmed", () => {
  it("reuses its ids, so a server that already has it adds nothing", () => {
    // Command receipts: a command id the server has handled is answered, not applied again.
    const receipts = new Map<CommandId, MessageId>();
    const messages: MessageId[] = [];
    const serverDispatch = (ids: {
      readonly commandId: CommandId;
      readonly messageId: MessageId;
    }) => {
      if (receipts.has(ids.commandId)) return;
      receipts.set(ids.commandId, ids.messageId);
      messages.push(ids.messageId);
    };
    let counter = 0;
    const fresh = () => {
      counter += 1;
      return {
        commandId: CommandId.make(`command-${counter}`),
        messageId: MessageId.make(`message-${counter}`),
      };
    };

    const first = idsForSend(null, "draft-a", fresh);
    // The server stored it, then restarted before the answer reached the client.
    serverDispatch(first);
    const unconfirmed = { ...first, draftFingerprint: "draft-a" };

    const retry = idsForSend(unconfirmed, "draft-a", fresh);
    expect(retry).toEqual(first);
    serverDispatch(retry);
    expect(messages).toEqual([first.messageId]);

    // An edited draft is a different message.
    const edited = idsForSend(unconfirmed, "draft-b", fresh);
    expect(edited.commandId).not.toBe(first.commandId);
    serverDispatch(edited);
    expect(messages).toEqual([first.messageId, edited.messageId]);
  });

  it("treats only lost or unanswered deliveries as unconfirmed", () => {
    const failWith = (error: unknown) => AsyncResult.failure<unknown, unknown>(Cause.fail(error));
    expect(isUnconfirmedSendFailure(AsyncResult.failure(Cause.interrupt()))).toBe(true);
    expect(
      isUnconfirmedSendFailure(
        failWith(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "socket closed",
              cause: new Error("socket closed"),
            }),
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isUnconfirmedSendFailure(
        failWith(
          new EnvironmentRpcUnavailableError({
            environmentId: EnvironmentId.make("tower"),
            message: "Tower did not confirm the message within 60 seconds.",
          }),
        ),
      ),
    ).toBe(true);
    // A rejection is final: resending its command id only repeats the rejection.
    expect(isUnconfirmedSendFailure(failWith(new Error("Thread is archived.")))).toBe(false);
    expect(isUnconfirmedSendFailure(AsyncResult.success(undefined))).toBe(false);
  });
});

describe("a send that never settles", () => {
  const connected = { phase: "connected" as const, generation: 4 };

  it("stops holding the composer once its deadline and margin pass", () => {
    const send = { generation: 4, deadlineMs: 1_000_000 };
    expect(sendInFlightBlocks(send, connected, 1_000_000)).toBe(true);
    expect(sendInFlightBlocks(send, connected, 1_000_000 + SEND_STUCK_GRACE_MS)).toBe(true);
    expect(sendInFlightBlocks(send, connected, 1_000_001 + SEND_STUCK_GRACE_MS)).toBe(false);
  });

  it("lets a later send through when an unconfirmed dispatch outlived every deadline", () => {
    const startedAt = new Date(5_000_000).toISOString();
    const limit = 5_000_000 + SEND_DEADLINE_MS + SEND_STUCK_GRACE_MS;
    expect(localDispatchIsAbandoned(startedAt, false, limit)).toBe(false);
    expect(localDispatchIsAbandoned(startedAt, false, limit + 1)).toBe(true);
    // A send that still owns the composer keeps its dispatch, however old.
    expect(localDispatchIsAbandoned(startedAt, true, limit + 1)).toBe(false);
    expect(localDispatchIsAbandoned(null, false, limit + 1)).toBe(false);
  });
});

describe("waking a resting host before a send", () => {
  it("gives up at the send deadline when the host never wakes", async () => {
    const wake = deferredResult<void>();
    const settled = settleWithin(wake.promise, SEND_DEADLINE_MS);
    await vi.advanceTimersByTimeAsync(SEND_DEADLINE_MS);
    const result = await settled;
    expect(result._tag === "Failure" && Cause.squash(result.cause)).toBeInstanceOf(
      SendTimeoutError,
    );
  });

  it("passes a wake through as it settles", async () => {
    const wake = deferredResult<void>();
    const settled = settleWithin(wake.promise, SEND_DEADLINE_MS);
    wake.resolve(AsyncResult.success(undefined));
    expect((await settled)._tag).toBe("Success");
  });
});
