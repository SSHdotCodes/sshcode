import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useCallback, useEffect } from "react";

// Settings, Workflows and Pull Requests replace the sidebar utility row with a
// Back button. Everything else (including Overview, Notes and Usage) keeps the
// utility row. Legacy `/projects/<key>` links redirect into settings, so they
// count too and are never remembered.
export function isSidebarUtilityPage(pathname: string) {
  return (
    pathname === "/settings" ||
    pathname.startsWith("/settings/") ||
    pathname.startsWith("/projects/") ||
    pathname === "/workflows" ||
    pathname.startsWith("/workflows/") ||
    pathname === "/pull-requests"
  );
}

let mainAppHref: string | null = null;
const setupChatKey = "sshcode:agent-setup-chat";
const readSetupChat = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ setup: Schema.String, path: Schema.String })),
);

// Mount once in the app shell. Records the latest main app URL so Back can
// return there no matter how many utility pages were visited since. The
// welcome wizard can also open from a chat that needs an agent. The year story
// closes to the page it was opened from, often Settings, so it is no place to
// leave Settings for.
export function MainAppLocationTracker() {
  const href = useLocation({
    select: (location) =>
      location.pathname === "/welcome" ||
      location.pathname === "/wrapped" ||
      isSidebarUtilityPage(location.pathname)
        ? null
        : location.href,
  });
  useEffect(() => {
    if (href !== null) mainAppHref = href;
  }, [href]);
  const setup = useLocation({
    select: ({ pathname, hash }) =>
      pathname === "/welcome" && hash.startsWith("agents:") ? hash : null,
  });
  // A sign-in can load the whole page again. Keep just this tab's chat path while setup is open.
  useEffect(() => {
    try {
      if (!setup) {
        sessionStorage.removeItem(setupChatKey);
      } else if (mainAppHref !== null) {
        const path = mainAppHref.split(/[?#]/u, 1)[0];
        sessionStorage.setItem(setupChatKey, JSON.stringify({ setup, path }));
      } else {
        const value = sessionStorage.getItem(setupChatKey);
        if (!value) return;
        const saved = readSetupChat(value);
        if (saved.setup === setup && /^\/[^/\\?#\s]+\/[^/\\?#\s]+$/u.test(saved.path)) {
          mainAppHref = saved.path;
        }
      }
    } catch {
      // In-memory navigation still works when the browser refuses storage.
    }
  }, [setup]);
  return null;
}

// Leaves a utility page for the last main app URL, or the thread list when
// the app was opened directly on a utility page.
export function useNavigateToMainApp({ replace = false } = {}) {
  const navigate = useNavigate();
  return useCallback(() => navigate({ href: mainAppHref ?? "/", replace }), [navigate, replace]);
}
