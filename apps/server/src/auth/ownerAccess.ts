import {
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  AuthSharingWriteScope,
} from "@t3tools/contracts";
import type { AuthenticatedSession } from "./EnvironmentAuth.ts";

/** The signed-in owner on desktop, on the private link, or on a paired device. */
export function isOwnerSession(
  session: Pick<
    AuthenticatedSession,
    "subject" | "method" | "scopes" | "desktopBootstrap" | "proofKeyThumbprint"
  >,
) {
  if (session.subject === "mcp-client" || session.subject.startsWith("guest:")) return false;
  if (!session.scopes.includes(AuthSettingsWriteScope)) return false;
  if (session.desktopBootstrap === true) return true;
  // Owner pairing on the private SSH link is the only paired grant with
  // access:write. A controller or linked agent gets neither owner grant.
  if (session.subject === "one-time-token") return session.scopes.includes(AuthAccessWriteScope);
  return (
    session.subject === "cloud-connect" &&
    session.method === "dpop-access-token" &&
    typeof session.proofKeyThumbprint === "string" &&
    session.proofKeyThumbprint.trim().length > 0 &&
    session.scopes.includes(AuthSharingWriteScope)
  );
}
