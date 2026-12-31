import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentSessionAtoms,
  NO_SCOPE_ANSWER_MESSAGE,
  sessionDeniesScope,
  sessionLookupFailed,
} from "@t3tools/client-runtime/state/session";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  type EnvironmentId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { useMemo } from "react";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { isElectron } from "../env";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const environmentSession = createEnvironmentSessionAtoms(connectionAtomRuntime);

const EMPTY_SESSION_STATE_ATOM = Atom.make(AsyncResult.initial<AuthSessionState>());

/** Uses the selected environment's grant, including cached scopes during a refresh. */
export function useEnvironmentScope(
  environmentId: EnvironmentId | null,
  scope: AuthEnvironmentScope,
): boolean {
  const result = useAtomValue(
    environmentId === null
      ? EMPTY_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(environmentId),
  );
  return sessionHasScope(result, scope);
}

/**
 * Whether the environment has yet to say what this client may do: after a start until it first
 * connects, and while the question does not get through. Not a refusal, so an action can wait
 * for the answer.
 */
export function useEnvironmentScopesPending(environmentId: EnvironmentId): boolean {
  const result = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  return AsyncResult.isInitial(result) || sessionLookupFailed(result);
}

/** Whether this connection is refused the computer's own sign-ins and saved keys. */
export function useOwnerActionsRefused(environmentId: EnvironmentId): boolean {
  const access = useAtomValue(environmentSession.ownerAccessAtom(environmentId));
  return access === "t3-connect" || access === "not-owner";
}

/**
 * Why this connection is refused the computer's own sign-ins and saved keys, or null when it isn't:
 * a browser tab, T3 Connect, or a login that isn't the owner's. Trying again does not help. The
 * desktop app is refused too while T3 Connect stands in for its own line to the computer.
 */
export function useOwnerActionsRefusal(
  environmentId: EnvironmentId,
  computer: string,
): string | null {
  const access = useAtomValue(environmentSession.ownerAccessAtom(environmentId));
  if (access !== "t3-connect" && access !== "not-owner") return null;
  if (!isElectron) {
    return access === "t3-connect"
      ? "Only the SSHCode desktop app can do this, not a browser."
      : `This browser isn't signed in to ${computer} as its owner. Pair it again over a direct connection, with a link that includes Manage access.`;
  }
  return access === "t3-connect"
    ? `SSHCode reaches ${computer} through T3 Connect right now, and this needs a direct connection.`
    : `SSHCode isn't signed in to ${computer} as its owner.`;
}

/** The scope check for an atom that reads session states itself. */
export function sessionHasScope(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
  scope: AuthEnvironmentScope,
): boolean {
  const session = Option.getOrNull(AsyncResult.value(result));
  return result._tag !== "Failure" && session !== null && sessionGrantsScope(session, scope);
}

/** Subscribe to the grants of every selected environment. */
export function useEnvironmentsWithScope(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  scope: AuthEnvironmentScope,
): ReadonlySet<EnvironmentId> {
  const permitted = useMemo(
    () =>
      Atom.make((get) => {
        const ids = new Set<EnvironmentId>();
        for (const { environmentId } of environments) {
          const result = get(environmentSession.sessionStateAtom(environmentId));
          if (sessionHasScope(result, scope)) {
            ids.add(environmentId);
          }
        }
        return ids;
      }),
    [environments, scope],
  );
  return useAtomValue(permitted);
}

export function readEnvironmentScope(
  environmentId: EnvironmentId,
  scope: AuthEnvironmentScope,
): boolean {
  return sessionHasScope(
    appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
    scope,
  );
}

export const CANNOT_CHANGE_CHATS_MESSAGE = "This connection cannot change chats.";

/** Why this client may not change chats: `refusal` once the environment said no, not before. */
export function readOperateRefusal(
  environmentId: EnvironmentId,
  refusal: string = CANNOT_CHANGE_CHATS_MESSAGE,
): string {
  const result = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  return sessionDeniesScope(result, AuthOrchestrationOperateScope)
    ? refusal
    : NO_SCOPE_ANSWER_MESSAGE;
}

/** This client's session on one environment, or null until it is known. */
export function readEnvironmentSession(environmentId: EnvironmentId): AuthSessionState | null {
  const result = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  return result._tag === "Failure" ? null : Option.getOrNull(AsyncResult.value(result));
}

const EMPTY_PREPARED_CONNECTION_ATOM = Atom.make(Option.none()).pipe(
  Atom.withLabel("web-prepared-connection:empty"),
);

const httpBaseUrlOf = (prepared: Option.Option<{ readonly httpBaseUrl: string }>) =>
  Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;

export function usePreparedConnection(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null
      ? EMPTY_PREPARED_CONNECTION_ATOM
      : environmentSession.preparedConnectionValueAtom(environmentId),
  );
}

/** Where the computer answers, for callers the rest of the connection does not concern. */
export function usePreparedHttpBaseUrl(environmentId: EnvironmentId | null): string | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_PREPARED_CONNECTION_ATOM
      : environmentSession.preparedConnectionValueAtom(environmentId),
    httpBaseUrlOf,
  );
}

export function readPreparedConnection(environmentId: EnvironmentId) {
  return Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
}

/**
 * This client's authenticated session on one environment, as reported by that
 * environment's `/api/auth/session` endpoint. `data` stays populated across
 * SWR revalidations; `isPending` is only meaningful before the first resolve.
 */
export function useEnvironmentSessionState(environmentId: EnvironmentId) {
  const result = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  return {
    data: Option.getOrNull(AsyncResult.value(result)),
    hasError: result._tag === "Failure",
    isPending: result.waiting,
  };
}
