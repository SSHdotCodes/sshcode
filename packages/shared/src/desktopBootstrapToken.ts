// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no createHmac or timingSafeEqual.
import * as NodeCrypto from "node:crypto";

/**
 * The desktop app and the backends it launches share one secret, delivered
 * over the backend's bootstrap channel and never sent to the renderer. Both
 * sides derive the bootstrap token for a time window from it, so the token the
 * renderer holds rotates every window without the desktop having to reach a
 * running backend. A backend accepts the previous, current and next window's
 * token: the previous one so a token works for between one and two windows,
 * and the next one because a WSL backend's clock can trail the Windows clock
 * that derived the token, which would otherwise reject every fresh token for
 * a moment after each boundary. A token is still dead two windows after it
 * was issued.
 */
export const DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS = 12 * 60 * 60 * 1000;

function windowIndex(nowMs: number): number {
  return Math.floor(nowMs / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);
}

function deriveToken(secret: string, window: number): string {
  return NodeCrypto.createHmac("sha256", secret)
    .update(`t3-desktop-bootstrap:${window}`)
    .digest("hex");
}

/** The token the desktop hands out at `nowMs`. */
export function currentDesktopBootstrapToken(secret: string, nowMs: number): string {
  return deriveToken(secret, windowIndex(nowMs));
}

/** Header sent by the desktop app to challenge a local backend listener on readiness probes. */
export const DESKTOP_BACKEND_CHALLENGE_HEADER = "x-t3-desktop-challenge";
/** Header returned by the child backend proving it received the desktop bootstrap secret. */
export const DESKTOP_BACKEND_PROOF_HEADER = "x-t3-desktop-proof";

const DESKTOP_BACKEND_CHALLENGE_PATTERN = /^[0-9a-f]{32,128}$/i;

export function isValidDesktopBackendChallenge(challenge: string): boolean {
  return DESKTOP_BACKEND_CHALLENGE_PATTERN.test(challenge);
}

/** Proves the HTTP listener received `secret` over the private bootstrap channel. */
export function computeDesktopBackendProof(secret: string, challenge: string): string {
  return NodeCrypto.createHmac("sha256", secret)
    .update(`t3-desktop-server-proof:${challenge.toLowerCase()}`)
    .digest("hex");
}

/** Verifies the child backend's HMAC proof for a one-time challenge nonce. */
export function isValidDesktopBackendProof(
  secret: string,
  challenge: string,
  proof: string,
): boolean {
  if (!isValidDesktopBackendChallenge(challenge)) return false;
  const expected = Buffer.from(computeDesktopBackendProof(secret, challenge));
  const presented = Buffer.from(proof.trim().toLowerCase());
  return expected.length === presented.length && NodeCrypto.timingSafeEqual(expected, presented);
}

/** Whether `token` is the previous, current or next window's token at `nowMs`. */
export function isValidDesktopBootstrapToken(
  secret: string,
  token: string,
  nowMs: number,
): boolean {
  const presented = Buffer.from(token);
  const current = windowIndex(nowMs);
  return [current - 1, current, current + 1].some((window) => {
    const expected = Buffer.from(deriveToken(secret, window));
    return expected.length === presented.length && NodeCrypto.timingSafeEqual(expected, presented);
  });
}
