/**
 * Session mode's login check for the encrypted socket (`E2eSocket.ts`).
 *
 * A client with no enrolled key sends, inside message 3, the login it would
 * have put on a `/ws` upgrade: the path and query with its socket ticket, or
 * its `Authorization` header. This rebuilds that upgrade and hands it to the
 * check `/ws` runs, so require mode, revocation, ticket audience and proof
 * replay all apply unchanged.
 *
 * One thing differs, and it is what makes the login safe to send before the
 * client knows who it is talking to. Message 3 is encrypted to whoever
 * answered message 2, and on a first connection that may be someone on the
 * path with a key of their own. So the login's DPoP proof is made for this
 * handshake: it names the encrypted socket, not `/ws`, and it carries the
 * handshake's transcript hash. A proof read out of one handshake fails here
 * against any other transcript, and fails on `/ws` (of this server and of
 * older ones) against the address. Only a proof-bound login can do that, so
 * no other kind is accepted.
 *
 * Nothing on the outer upgrade can stand in for the login. Its cookies and its
 * `Authorization` and `DPoP` headers are dropped; only `Host` and
 * `X-Forwarded-Proto` are kept, because a proof names the address it was made
 * for.
 *
 * @module E2eSessionLogin
 */
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { isTrustedOwnerKey, ownerKeyRemoved } from "../auth/TrustedOwnerKeys.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { noteOwnerPhone } from "../requestProvenance.ts";
import { E2E_SOCKET_PATH, type SessionCredential, type SessionLogin } from "./E2eSocket.ts";

const RPC_SOCKET_PATH = "/ws";
/** A base that a path-only URL resolves against and nothing else can equal. */
const BASE = "http://login.invalid";

/**
 * The upgrade a credential stands for, or undefined for anything but a `/ws` login: its query
 * (ticket and client parameters) on the encrypted socket's own path, which is the address its
 * proof names. A proof in the query is dropped: the one that counts is `credential.dpop`.
 */
const upgradeTarget = (url: string): string | undefined => {
  if (!url.startsWith("/")) return undefined;
  try {
    const parsed = new URL(url, BASE);
    if (parsed.origin !== BASE || parsed.pathname !== RPC_SOCKET_PATH) return undefined;
    parsed.searchParams.delete("dpop");
    return E2E_SOCKET_PATH + parsed.search;
  } catch {
    return undefined;
  }
};

/**
 * The login `credential` proves for the handshake whose transcript hash is `handshake`
 * (base64url, after message 2), or undefined when it is refused.
 */
export const authenticate = (
  credential: SessionCredential,
  handshake: string,
): Effect.Effect<
  SessionLogin | undefined,
  never,
  EnvironmentAuth.EnvironmentAuth | SessionStore.SessionStore | HttpServerRequest.HttpServerRequest
> =>
  Effect.gen(function* () {
    const target = upgradeTarget(credential.url);
    if (target === undefined) return undefined;
    const outer = yield* HttpServerRequest.HttpServerRequest;
    const headers: Record<string, string> = {};
    const host = outer.headers.host;
    const forwardedProto = outer.headers["x-forwarded-proto"];
    if (host !== undefined) headers.host = host;
    if (forwardedProto !== undefined) headers["x-forwarded-proto"] = forwardedProto;
    if (credential.authorization !== undefined) headers.authorization = credential.authorization;
    headers.dpop = credential.dpop;
    const upgrade = Object.create(outer, {
      method: { value: "GET" },
      url: { value: target },
      headers: { value: headers },
      cookies: { value: {} },
    }) as HttpServerRequest.HttpServerRequest;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const session = yield* auth
      .authenticateSessionHandshake(upgrade, handshake)
      // Why it was refused stays here; the client is told only that it was.
      .pipe(Effect.orElseSucceed(() => undefined));
    if (session === undefined) return undefined;
    // Noted in the same step as the trust check: a key added later finds this session to
    // reconnect, so no login is left open without the owner rights its key now has.
    noteOwnerPhone(session);
    const trustedOwnerPhone =
      session.subject === "cloud-connect" && isTrustedOwnerKey(session.proofKeyThumbprint);
    return {
      session,
      trustedOwnerPhone,
      invalidated: sessions
        .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
        // A login that can no longer be checked ends like a revoked one.
        .pipe(
          Effect.orElseSucceed(() => undefined),
          // An owner phone's encrypted socket and its viewers end when its key is removed,
          // whichever session it is on (renewed sessions included).
          Effect.raceFirst(
            trustedOwnerPhone ? ownerKeyRemoved(session.proofKeyThumbprint) : Effect.never,
          ),
        ),
    } satisfies SessionLogin;
  });
