import * as Schema from "effect/Schema";

export const DpopPublicJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String.check(Schema.isNonEmpty()),
  y: Schema.String.check(Schema.isNonEmpty()),
});
export type DpopPublicJwk = typeof DpopPublicJwk.Type;

/**
 * The claim of a proof made for one end-to-end handshake: the handshake's hash, base64url.
 * A login sent inside that handshake carries such a proof, so whoever decrypts the login
 * cannot use the proof anywhere else (`verifyDpopProof`, `expectedHandshake`).
 */
export const DPOP_HANDSHAKE_CLAIM = "t3hs";

/**
 * The claim of a socket proof from a client that has connected to this server encrypted and
 * whose user has since chosen to connect without encryption. The proof is signed by the
 * client's key, so nobody carrying the connection can add or remove it: a server that knows
 * the key connects encrypted takes an unencrypted login from it only with this claim.
 */
export const DPOP_PLAINTEXT_CLAIM = "t3plain";

/**
 * The `ath` input signed by a trusted owner phone when exchanging a server-issued single-use
 * challenge for a DPoP access token without the relay. Binding `environmentId` prevents a
 * cross-server challenge relay between two computers that trust the same phone key.
 */
export function ownerPhoneTokenBinding(environmentId: string, challenge: string): string {
  return `sshcode-owner-token-v1:${environmentId}:${challenge}`;
}

export function normalizeDpopHtu(url: string): string | null {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.search = "";
    return parsed.toString();
  } catch {
    return null;
  }
}
