import type { AuthSessionId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as SessionStore from "./SessionStore.ts";

/**
 * When the credential behind the current request stops being valid (design v3
 * amendments A-E5.7). Provided per socket by the end-to-end socket for its own
 * context: there it waits on the device store's removal or reset signal (and a
 * channel grant's revocation), never on `SessionStore`, which knows no E2E
 * sessions and would return at once.
 *
 * Plaintext requests never have it provided, so `awaitFor` runs exactly
 * `SessionStore.awaitInvalidation` for them, as before.
 */
export class SessionInvalidation extends Context.Service<
  SessionInvalidation,
  { readonly await: Effect.Effect<void> }
>()("t3/auth/SessionInvalidation") {}

/** Resolves when the request's credential is revoked, expired or otherwise invalid. */
export const awaitFor = (session: {
  readonly sessionId: AuthSessionId;
  readonly proofKeyThumbprint?: string;
}): Effect.Effect<
  void,
  SessionStore.SessionCredentialVerificationError,
  SessionStore.SessionStore
> =>
  Effect.flatMap(Effect.serviceOption(SessionInvalidation), (provided) =>
    Option.isSome(provided)
      ? provided.value.await
      : Effect.flatMap(SessionStore.SessionStore, (sessions) =>
          sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint),
        ),
  );
