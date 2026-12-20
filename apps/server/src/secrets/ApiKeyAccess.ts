// Authorize the original handshake before any E2E handler replaces HTTP headers.
// Pairing, browser traffic and saved keys share the same owner and route proof.
export { isDirectOwnerProof as canManageApiKeys } from "../requestProvenance.ts";
