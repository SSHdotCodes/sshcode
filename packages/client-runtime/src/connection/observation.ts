import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { isComputerAwayBehindRelay } from "./errors.ts";
import type { SupervisorConnectionState } from "./model.ts";

function issueKind(state: SupervisorConnectionState) {
  if (state.phase === "offline") return "offline";
  const failure = state.lastFailure;
  if (failure?._tag === "ConnectionBlockedError") {
    if (failure.identityChanged) return "identity";
    if (failure.pairingExpired) return "expired";
    if (failure.source === "cloud-session") return "cloud-sign-in";
    return "blocked";
  }
  // The service may have answered that only the computer behind it is away.
  if (
    failure?.source === "relay" &&
    !isComputerAwayBehindRelay(failure) &&
    (failure.reason === "relay-unavailable" || failure.reason === "timeout")
  )
    return "relay";
  return "unreachable";
}

export interface ConnectionIssue {
  readonly kind: ReturnType<typeof issueKind>;
  readonly since: number;
}

/**
 * Keep the first observation through retries, even when no chat for this computer is open.
 * The timestamp belongs to this window's or phone's state stream. It says nothing about when a remote
 * service went down. Clearing on success or disconnect keeps a second outage independent.
 */
export function observeConnection<E>(
  state: Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>,
) {
  type Observation = {
    readonly result: AsyncResult.AsyncResult<SupervisorConnectionState, E>;
    readonly issue: ConnectionIssue | null;
  };
  return Atom.make((get): Observation => {
    const result = get(state);
    const previous = Option.getOrNull(get.self<Observation>())?.issue ?? null;
    if (result._tag !== "Success") return { result, issue: previous };
    const current = result.value;
    if (
      current.phase === "connected" ||
      current.phase === "available" ||
      (current.phase === "connecting" && !current.hasConnected && !current.lastFailure && !previous)
    ) {
      return { result, issue: null };
    }
    const kind = issueKind(current);
    return {
      result,
      issue:
        previous?.kind === kind ? previous : { kind, since: previous?.since ?? result.timestamp },
    };
  });
}
