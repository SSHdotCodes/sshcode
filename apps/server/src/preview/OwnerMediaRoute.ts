// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous route digest for the signed media ticket
import * as NodeCrypto from "node:crypto";
import type { HttpServerRequest } from "effect/http";
import * as Option from "effect/Option";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import {
  httpRequestProvenance,
  isDirectOwnerProof,
  isDirectOwnerRoute,
} from "../requestProvenance.ts";

// Legacy media-ticket binding. A cloud-connect login never satisfies the
// plaintext proof below, and the browser no longer accepts a binding.
function directPath(request: HttpServerRequest.HttpServerRequest) {
  const route = httpRequestProvenance(request);
  if (!isDirectOwnerRoute(route) || route.socketLocal || route.localhostHost) return;
  const host = request.headers.host?.toLowerCase();
  const ip = Option.getOrUndefined(request.remoteAddress)?.trim();
  if (!host || !ip) return;
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([ip, host]))
    .digest("base64url");
}

export function ownerMediaRoute(
  session: Pick<AuthenticatedSession, "subject" | "method" | "scopes" | "proofKeyThumbprint">,
  request: HttpServerRequest.HttpServerRequest,
) {
  if (
    session.subject !== "cloud-connect" ||
    !isDirectOwnerProof(session, httpRequestProvenance(request))
  )
    return;
  return directPath(request);
}

export function canUseOwnerBrowser(
  session: AuthenticatedSession,
  request: HttpServerRequest.HttpServerRequest,
  transport: { readonly encrypted?: boolean } = {},
) {
  // A media ticket, even one with a legacy network binding, cannot stand
  // in for the phone's proof inside the encrypted session.
  return isDirectOwnerProof(session, httpRequestProvenance(request), transport);
}
