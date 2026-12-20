import type { Notification, NotificationBehavior } from "expo-notifications";

import {
  extractAgentNotificationDeepLink,
  matchesNotificationAccount,
} from "./notificationPayload";

const SHOW: NotificationBehavior = {
  shouldShowBanner: true,
  shouldShowList: true,
  shouldPlaySound: true,
  shouldSetBadge: false,
};

const SUPPRESS: NotificationBehavior = {
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
};

/**
 * Decides how a notification that arrives while the app is open is presented.
 * A notification for another cloud account or for the live thread on screen stays silent.
 * A cached or synchronizing thread may still be missing the event in the alert.
 */
export function foregroundNotificationBehavior(
  notification: Notification,
  deepLinkOnScreen: string | null,
  hasLiveFeed: (deepLink: string) => boolean,
  activeAccountId?: string | null,
): NotificationBehavior {
  if (
    activeAccountId !== undefined &&
    !matchesNotificationAccount({ notification }, activeAccountId)
  ) {
    return SUPPRESS;
  }
  const target = extractAgentNotificationDeepLink({ notification });
  if (target !== null && target === deepLinkOnScreen && hasLiveFeed(target)) {
    return SUPPRESS;
  }
  return SHOW;
}
