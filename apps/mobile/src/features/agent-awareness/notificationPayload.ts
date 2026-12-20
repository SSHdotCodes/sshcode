function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const data = (content as { readonly data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

/** Extracts the target cloud account id carried by a notification payload, if any. */
export function notificationAccountId(response: unknown): string | null {
  const data = dataFromNotificationResponse(response);
  if (!data) return null;
  for (const key of ["userId", "user_id", "accountId"] as const) {
    const value = data[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

/**
 * Returns false when a notification payload explicitly targets a cloud account that does not match
 * the currently signed-in account (including when signed out).
 */
export function matchesNotificationAccount(
  response: unknown,
  activeAccountId: string | null,
): boolean {
  const targetAccountId = notificationAccountId(response);
  if (targetAccountId === null) return true;
  return activeAccountId !== null && targetAccountId === activeAccountId;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (
    input.environmentId.trim().length === 0 ||
    input.threadId.trim().length === 0 ||
    hasControlChars(input.environmentId) ||
    hasControlChars(input.threadId) ||
    input.environmentId.includes("?") ||
    input.environmentId.includes("#") ||
    input.threadId.includes("?") ||
    input.threadId.includes("#")
  ) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    hasControlChars(value) ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

/**
 * The deep link a notification would have to carry to target the thread the
 * given route is showing, including its nested screens such as the file
 * inspector. Null when the route is not inside a thread.
 */
export function threadDeepLinkOnScreen(pathname: string): string | null {
  const path = pathname.split(/[?#]/, 1)[0] ?? "";
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(path);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(match[1]),
      threadId: decodeURIComponent(match[2]),
    });
  } catch {
    return null;
  }
}

export function extractAgentNotificationDeepLink(
  response: unknown,
  options?: { readonly activeAccountId?: string | null },
): string | null {
  if (options && "activeAccountId" in options) {
    if (!matchesNotificationAccount(response, options.activeAccountId ?? null)) {
      return null;
    }
  }
  const data = dataFromNotificationResponse(response);
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedDeepLink = normalizeThreadDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  return null;
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
  readonly activeAccountId?: string | null;
}): void {
  const responseId = identifierFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  const deepLink = extractAgentNotificationDeepLink(
    input.response,
    "activeAccountId" in input ? { activeAccountId: input.activeAccountId } : undefined,
  );
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) input.handledResponseIds.add(responseId);
}
