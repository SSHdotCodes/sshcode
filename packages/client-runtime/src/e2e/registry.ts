import { pseudoOriginLabel } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { E2eClientEvent } from "@t3tools/shared/e2e/client/socket";
import type { EncryptedStream, StreamClock, StreamSessionEvent } from "@t3tools/shared/e2e/streams";

import type { ConnectionAttemptError } from "../connection/model.ts";

export type E2eSessionHandle = Pick<
  Extract<E2eClientEvent, { readonly type: "open" }>["session"],
  "openStream" | "grantPreview"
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
  /** `open` names the newest of `live`. */
  state: State;
  /**
   * Every open session, oldest first. A connection check or a route race opens a second
   * connection beside the live one and drops the one it does not keep.
   */
  live: E2eSessionHandle[];
  readonly listeners: Map<
    EncryptedStream,
    { readonly handle: E2eSessionHandle; readonly listener: StreamListener }
  >;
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
        live: [],
        listeners: new Map(),
        waiters: new Set(),
      };
      entries.set(label, found);
    }
    return found;
  };
  const set = (found: Entry, state: State) => {
    found.state = state;
    for (const wake of found.waiters) wake();
  };
  /** Ends the requests of `sessions`: only a session that is gone ends its own requests. */
  const endRequests = (found: Entry, sessions: ReadonlyArray<E2eSessionHandle>) => {
    const ended = [...found.listeners].filter(([, watching]) => sessions.includes(watching.handle));
    for (const [stream] of ended) found.listeners.delete(stream);
    for (const [, watching] of ended) watching.listener({ type: "session-ended" });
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
    /** A connection opened a session. Sessions already open stay usable until they end. */
    opened(environmentId: string, handle: E2eSessionHandle) {
      const found = entry(environmentId);
      if (!found) return;
      if (!found.live.includes(handle)) found.live.push(handle);
      set(found, { kind: "open", handle });
    },
    /**
     * A connection ended. A blocked error fails waiting requests at once; others keep waiting.
     * `session` is the one this connection opened, if any. Its requests end with it. While
     * another session is open the environment stays open on that one: neither an older nor a
     * newer connection ending removes a session that is still live (H4).
     */
    ended(
      environmentId: string,
      error: ConnectionAttemptError | undefined,
      session?: E2eSessionHandle,
    ) {
      const found = entry(environmentId);
      if (!found) return;
      if (session !== undefined && found.live.includes(session)) {
        found.live = found.live.filter((open) => open !== session);
        endRequests(found, [session]);
      }
      const newest = found.live[found.live.length - 1];
      if (newest === undefined) set(found, { kind: "ended", error });
      else if (found.state.kind !== "open" || found.state.handle !== newest) {
        set(found, { kind: "open", handle: newest });
      }
    },
    /** Whether `handle` is still an open session for `label`. */
    isCurrent(label: string, handle: E2eSessionHandle) {
      return entries.get(label)?.live.includes(handle) === true;
    },
    /** The environment is gone: its label is free again and waiting requests fail now (L1). */
    forget(environmentId: string) {
      const found = entries.get(pseudoOriginLabel(environmentId));
      if (found?.environmentId !== environmentId) return;
      entries.delete(pseudoOriginLabel(environmentId));
      found.forgotten = true;
      const sessions = found.live;
      found.live = [];
      endRequests(found, sessions);
      set(found, { kind: "ended", error: undefined });
    },
    dispatch(environmentId: string, event: E2eStreamEvent) {
      const found = entries.get(pseudoOriginLabel(environmentId));
      if (found?.environmentId !== environmentId) return;
      const watching = found.listeners.get(event.stream);
      if (!watching) return;
      if (event.type === "stream-end") found.listeners.delete(event.stream);
      watching.listener(event);
    },
    /** Route a stream's events to `listener` until it ends or its session goes. */
    watch(
      label: string,
      handle: E2eSessionHandle,
      stream: EncryptedStream,
      listener: StreamListener,
    ) {
      const found = entries.get(label);
      if (!found || !found.live.includes(handle)) {
        listener({ type: "session-ended" });
        return () => {};
      }
      found.listeners.set(stream, { handle, listener });
      return () => {
        if (found.listeners.get(stream)?.listener === listener) found.listeners.delete(stream);
      };
    },
    /**
     * The newest open session for `label`, other than `after` (a session a request already
     * failed on).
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
          const handle = found!.live.findLast((open) => open !== options.after);
          if (handle !== undefined) {
            settle(() => resolve(handle));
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
