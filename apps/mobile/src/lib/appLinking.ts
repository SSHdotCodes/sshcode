import type { PendingRemoteLinkInviteStore } from "@t3tools/client-runtime/thread-links";

const APP_LINK_SCHEME = /^(?:sshcode(?:-dev|-preview)?|exps?|exp\+[a-z\d+.-]+):\/\//i;
const SCHEME_ONLY_APP_LINK = /^sshcode(?:-dev|-preview)?:\/*$/i;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
// Internal confirmation and clone-destination screens require in-app context; an external URL must
// never drop directly into them with attacker-supplied repository URLs or confirmation params.
const isInternalScreen = ([first, second, , fourth]: ReadonlyArray<string>) =>
  (first === "new" && second === "add-project") ||
  (first === "threads" && fourth === "git-confirm");

/** The path's parts as the router reads them: repeated slashes and encoded letters change nothing. */
function appLinkSegments(url: string): ReadonlyArray<string> | null {
  if (hasControlChars(url)) return null;
  const trimmed = url.trim();
  if (!trimmed || !APP_LINK_SCHEME.test(trimmed)) return null;
  const path = trimmed.slice(trimmed.indexOf("://") + 3).split(/[?#]/, 1)[0] ?? "";
  try {
    return path
      .split("/")
      .filter((segment) => segment !== "")
      .map((segment) => decodeURIComponent(segment).toLowerCase());
  } catch {
    return null;
  }
}

/**
 * `<scheme>://link/<host>#v=1&s=<secret>`, opened from another computer's Link invite page.
 * Matches malformed ones too, so no invite secret ever lands in navigation params.
 */
export function isRemoteLinkInviteAppLink(url: string): boolean {
  const trimmed = url.trim();
  if (!APP_LINK_SCHEME.test(trimmed)) return false;
  return /^[a-z][a-z\d+.-]*:\/\/link(?:[/?#]|$)/i.test(trimmed);
}

/**
 * The Expo dev client launches the app via
 * <scheme>://expo-development-client/?url=<packager> — that URL addresses
 * the launcher, not app navigation. Without this filter it falls through
 * to the NotFound wildcard route on every dev launch.
 * expo-sharing uses a private lifecycle URL only to wake the app. The
 * persisted share inbox in App.tsx owns navigation once the payload is durable.
 * A scheme-only URL, as sent by iOS dictation keyboards returning to the app,
 * only wakes the app and must not reset navigation to Home.
 * Link invites go to the invite store instead (see takeAppLink).
 */
export function shouldHandleAppLink(url: string): boolean {
  if (hasControlChars(url)) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (!APP_LINK_SCHEME.test(trimmed)) return false;
  if (
    trimmed.includes("expo-development-client") ||
    trimmed.includes("://expo-sharing") ||
    SCHEME_ONLY_APP_LINK.test(trimmed) ||
    isRemoteLinkInviteAppLink(trimmed)
  ) {
    return false;
  }
  const segments = appLinkSegments(trimmed);
  return segments !== null && !isInternalScreen(segments);
}

/**
 * The URL navigation should open, or null. A Link invite carries its secret in the URL, so it
 * goes only to the in-memory invite store, which the invite sheet reads.
 */
export function takeAppLink(
  url: string | null,
  invites: Pick<PendingRemoteLinkInviteStore, "receiveDeepLink">,
): string | null {
  if (url === null) return null;
  if (isRemoteLinkInviteAppLink(url)) {
    invites.receiveDeepLink(url);
    return null;
  }
  return shouldHandleAppLink(url) ? url : null;
}
