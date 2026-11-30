import { pseudoOriginLabel } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { E2eClientEvent } from "@t3tools/shared/e2e/client/socket";
import type { EncryptedStream, StreamClock, StreamSessionEvent } from "@t3tools/shared/e2e/streams";

import type { ConnectionAttemptError } from "../connection/model.ts";

export type E2eSessionHandle = Pick<
  Extract<E2eClientEvent, { readonly type: "open" }>["session"],
  "openStream"
>;
export type E2eStreamEvent = Extract<StreamSessionEvent, { readonly stream: EncryptedStream }>;
type StreamListener = (event: E2eStreamEvent | { readonly type: "session-ended" }) => void;

/** How long a request waits for an encrypted session that is opening or reconnecting (§6.6). */
export const SESSION_WAIT_MS = 30_000;

type State =
  | { readonly kind: "opening" }
  | { readonly kind: "open"; readonly handle: E2eSessionHandle }
  | { readonly kind: "ended"; readonly error: ConnectionAttemptError | undefined };

interface Entry {
  readonly environmentId: string;
  forgotten?: true;
  state: State;
  readonly listeners: Map<EncryptedStream, StreamListener>;
  readonly waiters: Set<() => void>;
}

export class E2eSessionUnavailable extends Error {
  readonly error: ConnectionAttemptError | undefined;
  constructor(message: string, error?: ConnectionAttemptError) {
    super(message);
    this.error = error;
  }
}

/**
 * The encrypted sessions of this client, by pseudo-origin label (§8.4). The RPC session
 * reports each connection's life; `environmentFetch` takes the open one or waits for it.
 */
export function makeE2eSessionRegistry(clock: StreamClock) {
  const entries = new Map<string, Entry>();

  /** This environment's entry; undefined when another environment already holds its label. */
  const entry = (environmentId: string) => {
    const label = pseudoOriginLabel(environmentId);
    let found = entries.get(label);
    if (found && found.environmentId !== environmentId) return undefined;
    if (!found) {
      found = {
        environmentId,
        state: { kind: "opening" },
        listeners: new Map(),
        waiters: new Set(),
      };
      entries.set(label, found);
    }
    return found;
  };
  const set = (found: Entry | undefined, state: State) => {
    if (!found) return;
    const previous = found.state;
    found.state = state;
    if (previous.kind === "open" && (state.kind !== "open" || state.handle !== previous.handle)) {
      const listeners = [...found.listeners.values()];
      found.listeners.clear();
      for (const listener of listeners) listener({ type: "session-ended" });
    }
    for (const wake of found.waiters) wake();
  };

  return {
    /**
     * A connection is being established (or re-established) for this environment. False when a
     * different environment id already maps to the same label: that one must not connect.
     */
    connecting(environmentId: string): boolean {
      const found = entry(environmentId);
      if (!found) return false;
      if (found.state.kind !== "open") set(found, { kind: "opening" });
      return true;
    },
    opened(environmentId: string, handle: E2eSessionHandle) {
      set(entry(environmentId), { kind: "open", handle });
    },
    /**
     * A connection ended. A blocked error fails waiting requests at once; others keep waiting.
     * `session` is the one this connection opened, if any: the end of an older or losing
     * connection never removes a different open session (H4).
     */
    ended(
      environmentId: string,
      error: ConnectionAttemptError | undefined,
      session?: E2eSessionHandle,
    ) {
      const found = entry(environmentId);
      if (found?.state.kind === "open" && found.state.handle !== session) return;
      set(found, { kind: "ended", error });
    },
    /** Whether `handle` is still the open session for `label`. */
    isCurrent(label: string, handle: E2eSessionHandle) {
      const found = entries.get(label);
      return found?.state.kind === "open" && found.state.handle === handle;
    },
    /** The environment is gone: its label is free again and waiting requests fail now (L1). */
    forget(environmentId: string) {
      const found = entries.get(pseudoOriginLabel(environmentId));
      if (found?.environmentId !== environmentId) return;
      entries.delete(pseudoOriginLabel(environmentId));
      found.forgotten = true;
      set(found, { kind: "ended", error: undefined });
    },
    dispatch(environmentId: string, event: E2eStreamEvent) {
      const found = entries.get(pseudoOriginLabel(environmentId));
      if (found?.environmentId !== environmentId) return;
      const listener = found.listeners.get(event.stream);
      if (!listener) return;
      if (event.type === "stream-end") found.listeners.delete(event.stream);
      listener(event);
    },
    /** Route a stream's events to `listener` until it ends or its session goes. */
    watch(
      label: string,
      handle: E2eSessionHandle,
      stream: EncryptedStream,
      listener: StreamListener,
    ) {
      const found = entries.get(label);
      if (!found || found.state.kind !== "open" || found.state.handle !== handle) {
        listener({ type: "session-ended" });
        return () => {};
      }
      found.listeners.set(stream, listener);
      return () => {
        if (found.listeners.get(stream) === listener) found.listeners.delete(stream);
      };
    },
    /**
     * The open session for `label`, other than `after` (a session a request already failed on).
     * Waits while opening or reconnecting, up to `SESSION_WAIT_MS` or the signal.
     */
    acquire(
      label: string,
      options: { readonly signal?: AbortSignal | null; readonly after?: E2eSessionHandle } = {},
    ): Promise<E2eSessionHandle> {
      const found = entries.get(label);
      if (!found) {
        return Promise.reject(
          new E2eSessionUnavailable("Not connected with end-to-end encryption."),
        );
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        let cancel = () => {};
        const settle = (run: () => void) => {
          if (settled) return;
          settled = true;
          found.waiters.delete(check);
          cancel();
          options.signal?.removeEventListener("abort", onAbort);
          run();
        };
        const onAbort = () =>
          settle(() => reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError")));
        function check() {
          const state = found!.state;
          if (state.kind === "open" && state.handle !== options.after) {
            settle(() => resolve(state.handle));
          } else if (found!.forgotten) {
            settle(() =>
              reject(new E2eSessionUnavailable("Not connected with end-to-end encryption.")),
            );
          } else if (state.kind === "ended" && state.error?._tag === "ConnectionBlockedError") {
            const error = state.error;
            settle(() => reject(new E2eSessionUnavailable(error.detail, error)));
          }
        }
        if (options.signal?.aborted) return onAbort();
        check();
        if (settled) return;
        found.waiters.add(check);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        cancel = clock.schedule(SESSION_WAIT_MS, () =>
          settle(() => {
            const error = found.state.kind === "ended" ? found.state.error : undefined;
            reject(
              new E2eSessionUnavailable(
                error?.detail ?? "The encrypted connection did not open in time.",
                error,
              ),
            );
          }),
        );
      });
    },
  };
}

export type E2eSessionRegistry = ReturnType<typeof makeE2eSessionRegistry>;
