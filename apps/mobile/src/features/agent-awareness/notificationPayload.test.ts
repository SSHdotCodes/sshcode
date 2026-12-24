import { describe, expect, it, vi } from "vite-plus/test";
import {
  extractAgentNotificationDeepLink,
  matchesNotificationAccount,
  notificationAccountId,
  routeAgentNotificationResponseOnce,
  threadDeepLinkOnScreen,
} from "./notificationPayload";

// Helper to build a notification response shape
function makeNotificationResponse(data: Record<string, unknown>, identifier = "resp-1") {
  return {
    notification: {
      request: {
        identifier,
        content: { data },
      },
    },
  };
}

describe("notificationAccountId", () => {
  it("extracts userId from valid notification response", () => {
    const response = makeNotificationResponse({ userId: "user-123" });
    expect(notificationAccountId(response)).toBe("user-123");
  });

  it("extracts user_id from valid notification response", () => {
    const response = makeNotificationResponse({ user_id: "user-456" });
    expect(notificationAccountId(response)).toBe("user-456");
  });

  it("extracts accountId from valid notification response", () => {
    const response = makeNotificationResponse({ accountId: "acc-789" });
    expect(notificationAccountId(response)).toBe("acc-789");
  });

  it("trims whitespace from the account ID", () => {
    const response = makeNotificationResponse({ userId: "  user-123  " });
    expect(notificationAccountId(response)).toBe("user-123");
  });

  it("prefers userId over user_id over accountId", () => {
    const response = makeNotificationResponse({
      userId: "first",
      user_id: "second",
      accountId: "third",
    });
    expect(notificationAccountId(response)).toBe("first");
  });

  it("skips empty string values", () => {
    const response = makeNotificationResponse({ userId: "", user_id: "valid" });
    expect(notificationAccountId(response)).toBe("valid");
  });

  it("skips whitespace-only string values", () => {
    const response = makeNotificationResponse({ userId: "   ", accountId: "valid" });
    expect(notificationAccountId(response)).toBe("valid");
  });

  it("returns null for non-string values", () => {
    const response = makeNotificationResponse({ userId: 123, accountId: {} });
    expect(notificationAccountId(response)).toBeNull();
  });

  it("returns null for null response", () => {
    expect(notificationAccountId(null)).toBeNull();
  });

  it("returns null for non-object response", () => {
    expect(notificationAccountId("string")).toBeNull();
    expect(notificationAccountId(123)).toBeNull();
  });

  it("returns null for response without notification", () => {
    expect(notificationAccountId({})).toBeNull();
  });

  it("returns null for response with null notification", () => {
    expect(notificationAccountId({ notification: null })).toBeNull();
  });

  it("returns null for response with non-object notification", () => {
    expect(notificationAccountId({ notification: "string" })).toBeNull();
  });

  it("returns null for response without request", () => {
    expect(notificationAccountId({ notification: {} })).toBeNull();
  });

  it("returns null for response with null request", () => {
    expect(
      notificationAccountId({ notification: { request: null } }),
    ).toBeNull();
  });

  it("returns null for response without content", () => {
    expect(notificationAccountId({ notification: { request: {} } })).toBeNull();
  });

  it("returns null for response with null content", () => {
    expect(
      notificationAccountId({ notification: { request: { content: null } } }),
    ).toBeNull();
  });

  it("returns null for response without data", () => {
    expect(
      notificationAccountId({ notification: { request: { content: {} } } }),
    ).toBeNull();
  });

  it("returns null for response with null data", () => {
    expect(
      notificationAccountId({ notification: { request: { content: { data: null } } } }),
    ).toBeNull();
  });

  it("returns null for response with non-object data", () => {
    expect(
      notificationAccountId({ notification: { request: { content: { data: "string" } } } }),
    ).toBeNull();
  });
});

describe("matchesNotificationAccount", () => {
  it("returns true when notification has no account ID", () => {
    const response = makeNotificationResponse({ deepLink: "/threads/env/thread" });
    expect(matchesNotificationAccount(response, "user-123")).toBe(true);
    expect(matchesNotificationAccount(response, null)).toBe(true);
  });

  it("returns true when target matches active account", () => {
    const response = makeNotificationResponse({ userId: "user-123" });
    expect(matchesNotificationAccount(response, "user-123")).toBe(true);
  });

  it("returns false when target does not match active account", () => {
    const response = makeNotificationResponse({ userId: "user-456" });
    expect(matchesNotificationAccount(response, "user-123")).toBe(false);
  });

  it("returns false when signed out (activeAccountId is null) and notification has target", () => {
    const response = makeNotificationResponse({ userId: "user-123" });
    expect(matchesNotificationAccount(response, null)).toBe(false);
  });

  it("returns true when notification has no target and signed out", () => {
    const response = makeNotificationResponse({});
    expect(matchesNotificationAccount(response, null)).toBe(true);
  });
});

describe("threadDeepLinkOnScreen", () => {
  it("generates deep link for simple thread path", () => {
    expect(threadDeepLinkOnScreen("/threads/env-123/thread-456")).toBe(
      "/threads/env-123/thread-456",
    );
  });

  it("generates deep link for nested thread path", () => {
    expect(threadDeepLinkOnScreen("/threads/env-123/thread-456/files/abc")).toBe(
      "/threads/env-123/thread-456",
    );
  });

  it("strips query string", () => {
    expect(threadDeepLinkOnScreen("/threads/env-123/thread-456?foo=bar")).toBe(
      "/threads/env-123/thread-456",
    );
  });

  it("strips hash", () => {
    expect(threadDeepLinkOnScreen("/threads/env-123/thread-456#section")).toBe(
      "/threads/env-123/thread-456",
    );
  });

  it("strips both query and hash", () => {
    expect(threadDeepLinkOnScreen("/threads/env-123/thread-456?foo=bar#section")).toBe(
      "/threads/env-123/thread-456",
    );
  });

  it("returns null for non-thread paths", () => {
    expect(threadDeepLinkOnScreen("/settings")).toBeNull();
    expect(threadDeepLinkOnScreen("/")).toBeNull();
    expect(threadDeepLinkOnScreen("")).toBeNull();
  });

  it("returns null for path with only environment", () => {
    expect(threadDeepLinkOnScreen("/threads/env-123")).toBeNull();
  });

  it("returns null for path with only /threads", () => {
    expect(threadDeepLinkOnScreen("/threads")).toBeNull();
  });

  it("encodes special characters in environment and thread IDs", () => {
    expect(threadDeepLinkOnScreen("/threads/env with spaces/thread-123")).toBe(
      "/threads/env%20with%20spaces/thread-123",
    );
  });

  it("handles URL-encoded input", () => {
    expect(threadDeepLinkOnScreen("/threads/env%20123/thread-456")).toBe(
      "/threads/env%20123/thread-456",
    );
  });

  it("returns null for malformed percent-encoding", () => {
    expect(threadDeepLinkOnScreen("/threads/env%ZZ/thread-456")).toBeNull();
  });

  it("returns null for environment ID with control characters", () => {
    expect(threadDeepLinkOnScreen("/threads/env\x00/thread-456")).toBeNull();
  });

  it("returns null for thread ID with control characters", () => {
    expect(threadDeepLinkOnScreen("/threads/env-123/thread\x1f")).toBeNull();
  });
});

describe("extractAgentNotificationDeepLink", () => {
  it("extracts deepLink from notification data", () => {
    const response = makeNotificationResponse({ deepLink: "/threads/env-123/thread-456" });
    expect(extractAgentNotificationDeepLink(response)).toBe("/threads/env-123/thread-456");
  });

  it("normalizes valid deepLink", () => {
    const response = makeNotificationResponse({ deepLink: "/threads/env%20123/thread-456" });
    expect(extractAgentNotificationDeepLink(response)).toBe("/threads/env%20123/thread-456");
  });

  it("falls back to environmentId and threadId when deepLink is invalid", () => {
    const response = makeNotificationResponse({
      deepLink: "not-a-valid-link",
      environmentId: "env-123",
      threadId: "thread-456",
    });
    expect(extractAgentNotificationDeepLink(response)).toBe("/threads/env-123/thread-456");
  });

  it("uses environmentId and threadId when deepLink is missing", () => {
    const response = makeNotificationResponse({ environmentId: "env-123", threadId: "thread-456" });
    expect(extractAgentNotificationDeepLink(response)).toBe("/threads/env-123/thread-456");
  });

  it("returns null when environmentId or threadId is missing", () => {
    const response = makeNotificationResponse({ environmentId: "env-123" });
    expect(extractAgentNotificationDeepLink(response)).toBeNull();
  });

  it("returns null when environmentId is not a string", () => {
    const response = makeNotificationResponse({ environmentId: 123, threadId: "thread-456" });
    expect(extractAgentNotificationDeepLink(response)).toBeNull();
  });

  it("returns null for non-object response", () => {
    expect(extractAgentNotificationDeepLink(null)).toBeNull();
    expect(extractAgentNotificationDeepLink("string")).toBeNull();
  });

  it("respects activeAccountId option - match", () => {
    const response = makeNotificationResponse({
      userId: "user-123",
      environmentId: "env-123",
      threadId: "thread-456",
    });
    expect(
      extractAgentNotificationDeepLink(response, { activeAccountId: "user-123" }),
    ).toBe("/threads/env-123/thread-456");
  });

  it("respects activeAccountId option - mismatch", () => {
    const response = makeNotificationResponse({
      userId: "user-456",
      environmentId: "env-123",
      threadId: "thread-456",
    });
    expect(
      extractAgentNotificationDeepLink(response, { activeAccountId: "user-123" }),
    ).toBeNull();
  });

  it("respects activeAccountId option - signed out with targeted notification", () => {
    const response = makeNotificationResponse({
      userId: "user-123",
      environmentId: "env-123",
      threadId: "thread-456",
    });
    expect(extractAgentNotificationDeepLink(response, { activeAccountId: null })).toBeNull();
  });

  it("respects activeAccountId option - signed out with untargeted notification", () => {
    const response = makeNotificationResponse({ environmentId: "env-123", threadId: "thread-456" });
    expect(
      extractAgentNotificationDeepLink(response, { activeAccountId: null }),
    ).toBe("/threads/env-123/thread-456");
  });

  it("ignores activeAccountId when option not provided", () => {
    const response = makeNotificationResponse({
      userId: "user-456",
      environmentId: "env-123",
      threadId: "thread-456",
    });
    expect(extractAgentNotificationDeepLink(response)).toBe("/threads/env-123/thread-456");
  });

  it("returns null for deepLink with control characters", () => {
    const response = makeNotificationResponse({ deepLink: "/threads/env\x00/thread-456" });
    expect(extractAgentNotificationDeepLink(response)).toBeNull();
  });

  it("returns null for deepLink with query string", () => {
    const response = makeNotificationResponse({ deepLink: "/threads/env-123/thread-456?foo=bar" });
    // Should fall back to environmentId/threadId if present, otherwise null
    expect(extractAgentNotificationDeepLink(response)).toBeNull();
  });

  it("encodes environmentId and threadId with special characters", () => {
    const response = makeNotificationResponse({
      environmentId: "env with spaces",
      threadId: "thread#123",
    });
    // # is rejected by encodeThreadDeepLink
    expect(extractAgentNotificationDeepLink(response)).toBeNull();
  });

  it("encodes environmentId with special characters (no # or ?)", () => {
    const response = makeNotificationResponse({
      environmentId: "env with spaces",
      threadId: "thread-123",
    });
    expect(extractAgentNotificationDeepLink(response)).toBe(
      "/threads/env%20with%20spaces/thread-123",
    );
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it("navigates and marks response as handled", () => {
    const handledIds = new Set<string>();
    const navigate = vi.fn();
    const response = makeNotificationResponse(
      { environmentId: "env-123", threadId: "thread-456" },
      "resp-1",
    );

    routeAgentNotificationResponseOnce({
      handledResponseIds: handledIds,
      response,
      navigate,
    });

    expect(navigate).toHaveBeenCalledWith("/threads/env-123/thread-456");
    expect(handledIds.has("resp-1")).toBe(true);
  });

  it("does not navigate again for already-handled response", () => {
    const handledIds = new Set<string>(["resp-1"]);
    const navigate = vi.fn();
    const response = makeNotificationResponse(
      { environmentId: "env-123", threadId: "thread-456" },
      "resp-1",
    );

    routeAgentNotificationResponseOnce({
      handledResponseIds: handledIds,
      response,
      navigate,
    });

    expect(navigate).not.toHaveBeenCalled();
  });

  it("does not navigate when no deep link can be extracted", () => {
    const handledIds = new Set<string>();
    const navigate = vi.fn();
    const response = makeNotificationResponse({}, "resp-1");

    routeAgentNotificationResponseOnce({
      handledResponseIds: handledIds,
      response,
      navigate,
    });

    expect(navigate).not.toHaveBeenCalled();
    expect(handledIds.has("resp-1")).toBe(true);
  });

  it("handles response without identifier", () => {
    const handledIds = new Set<string>();
    const navigate = vi.fn();
    const response = {
      notification: {
        request: {
          content: { data: { environmentId: "env-123", threadId: "thread-456" } },
        },
      },
    };

    routeAgentNotificationResponseOnce({
      handledResponseIds: handledIds,
      response,
      navigate,
    });

    expect(navigate).toHaveBeenCalledWith("/threads/env-123/thread-456");
    expect(handledIds.size).toBe(0);
  });

  it("respects activeAccountId filter", () => {
    const handledIds = new Set<string>();
    const navigate = vi.fn();
    const response = makeNotificationResponse(
      { userId: "user-456", environmentId: "env-123", threadId: "thread-456" },
      "resp-1",
    );

    routeAgentNotificationResponseOnce({
      handledResponseIds: handledIds,
      response,
      navigate,
      activeAccountId: "user-123",
    });

    expect(navigate).not.toHaveBeenCalled();
    expect(handledIds.has("resp-1")).toBe(true);
  });

  it("navigates when activeAccountId matches", () => {
    const handledIds = new Set<string>();
    const navigate = vi.fn();
    const response = makeNotificationResponse(
      { userId: "user-123", environmentId: "env-123", threadId: "thread-456" },
      "resp-1",
    );

    routeAgentNotificationResponseOnce({
      handledResponseIds: handledIds,
      response,
      navigate,
      activeAccountId: "user-123",
    });

    expect(navigate).toHaveBeenCalledWith("/threads/env-123/thread-456");
  });

  it("handles non-object response", () => {
    const handledIds = new Set<string>();
    const navigate = vi.fn();

    routeAgentNotificationResponseOnce({
      handledResponseIds: handledIds,
      response: null,
      navigate,
    });

    expect(navigate).not.toHaveBeenCalled();
  });
});
