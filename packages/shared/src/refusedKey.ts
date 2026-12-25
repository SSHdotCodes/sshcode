const REFUSED_KEY =
  /\b(?:incorrect|invalid|expired|revoked|refused|rejected|disabled)\b[^\n]{0,16}\bapi key\b|\bapi key\b[^\n]{0,40}\b(?:not valid|invalid|incorrect|expired|revoked|refused|rejected|disabled|leaked)\b/iu;
// Both hold a key behind a sign-in: signing in again is what helps there.
const SIGN_IN_KEY = /\/login\b|\bcursor api key\b/iu;

/**
 * Whether a provider's words say it turned down the API key itself. Another key helps then, and
 * signing in again does not.
 */
export function isRefusedKey(message: string, code?: string | null): boolean {
  const text = `${code ?? ""} ${message}`.replaceAll(/[_-]/gu, " ");
  return REFUSED_KEY.test(text) && !SIGN_IN_KEY.test(text);
}

/** What the person does about it, in one short line. */
export const REFUSED_KEY_REASON = "API key refused. Replace it.";
