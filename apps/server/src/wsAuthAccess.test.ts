import { AuthSessionId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type * as SessionStore from "./auth/SessionStore.ts";
import { authAccessEvents } from "./ws.ts";

it.effect("a revocation published while the auth snapshot loads still reaches the client", () =>
  Effect.gen(function* () {
    const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
    const revoked = AuthSessionId.make("session-revoked");
    const loadSnapshot = PubSub.publish(sessionChanges, {
      type: "clientRemoved",
      sessionId: revoked,
    }).pipe(Effect.as({ pairingLinks: [], clientSessions: [] }));

    const events = yield* authAccessEvents(
      loadSnapshot,
      [Stream.fromPubSub(sessionChanges)],
      AuthSessionId.make("session-current"),
    ).pipe(Stream.take(2), Stream.runCollect);

    expect(events.map((event) => event.type)).toEqual(["snapshot", "clientRemoved"]);
    expect(events[1]?.payload).toEqual({ sessionId: revoked });
  }),
);
