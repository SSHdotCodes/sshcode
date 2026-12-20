import * as Notifications from "expo-notifications";

export const AGENT_SENSITIVE_ACTION_CATEGORY_ID = "agent-sensitive-action";

/**
 * System-enforced options for sensitive notification actions: require device unlock on iOS
 * (`UNNotificationActionOptions.authenticationRequired`) without adding extra taps once unlocked.
 */
export const SENSITIVE_NOTIFICATION_ACTION_OPTIONS = {
  isAuthenticationRequired: true,
  opensAppToForeground: true,
} as const;

export function createSensitiveNotificationAction(input: {
  readonly identifier: string;
  readonly buttonTitle: string;
  readonly isDestructive?: boolean;
}): Notifications.NotificationAction {
  return {
    identifier: input.identifier,
    buttonTitle: input.buttonTitle,
    options: {
      ...SENSITIVE_NOTIFICATION_ACTION_OPTIONS,
      ...(input.isDestructive ? { isDestructive: true } : {}),
    },
  };
}

function setNotificationCategoryFn(): typeof Notifications.setNotificationCategoryAsync | null {
  try {
    const fn = Notifications.setNotificationCategoryAsync;
    return typeof fn === "function" ? fn : null;
  } catch {
    return null;
  }
}

/**
 * Registers notification categories for sensitive interactive actions with system
 * `isAuthenticationRequired: true`, keeping unlocked owner actions one tap while requiring device
 * authentication when tapped from a locked screen.
 */
export async function registerSensitiveNotificationCategories(platform?: string): Promise<void> {
  if (platform !== undefined && platform !== "ios") {
    return;
  }
  const setCategory = setNotificationCategoryFn();
  if (!setCategory) {
    return;
  }
  try {
    await setCategory(AGENT_SENSITIVE_ACTION_CATEGORY_ID, [
      createSensitiveNotificationAction({
        identifier: "respond",
        buttonTitle: "Respond",
      }),
      createSensitiveNotificationAction({
        identifier: "approve",
        buttonTitle: "Approve",
      }),
    ]);
  } catch {
    // Non-fatal: permission and foreground alert flows remain available if category setup fails.
  }
}
