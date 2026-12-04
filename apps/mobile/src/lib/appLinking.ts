import type { PendingRemoteLinkInviteStore } from "@t3tools/client-runtime/thread-links";

/**
 * `<scheme>://link/<host>#v=1&s=<secret>`, opened from another computer's Link invite page.
 * Matches malformed ones too, so no invite secret ever lands in navigation params.
 */
export function isRemoteLinkInviteAppLink(url: string): boolean {
  return /^[a-z][a-z\d+.-]*:\/\/link(?:[/?#]|$)/i.test(url.trim());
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
  return (
    !url.includes("expo-development-client") &&
    !url.includes("://expo-sharing") &&
    !/^sshcode(-dev|-preview)?:\/*$/.test(url) &&
    !isRemoteLinkInviteAppLink(url)
  );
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
