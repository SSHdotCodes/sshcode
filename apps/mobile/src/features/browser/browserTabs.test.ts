import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { browserTabTitle, latestBrowserTab, showBrowserTabInChat } from "./browserTabs";

const blank: PreviewSessionSnapshot = {
  threadId: "thread",
  tabId: "empty",
  runtime: "server",
  automationOwner: "agent",
  reveal: false,
  navStatus: { _tag: "Idle" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-12-15T08:30:00Z",
};

describe("browser tabs above the mobile composer", () => {
  it("names an agent recording even when the page has no title", () => {
    const tab: PreviewSessionSnapshot = {
      ...blank,
      navStatus: { _tag: "Loading", title: "", url: "https://example.com/" },
    };
    expect(browserTabTitle({ ...tab, agentRecording: true })).toBe("Recording · example.com");
    expect(browserTabTitle({ ...tab, agentRecording: false })).toBe("example.com");
  });

  it("reclaims the row when only empty background agent tabs remain", () => {
    const tabs: PreviewSessionSnapshot[] = [
      blank,
      { ...blank, tabId: "b", profileId: "incognito" },
      { ...blank, tabId: "c", navStatus: { _tag: "Success", url: "about:blank", title: "" } },
    ];
    expect(tabs.filter(showBrowserTabInChat)).toEqual([]);
  });

  it("keeps user tabs, explicit reveals and pending loads", () => {
    const { automationOwner: _owner, ...user } = blank;
    expect(showBrowserTabInChat(user)).toBe(true);
    expect(showBrowserTabInChat({ ...blank, reveal: true })).toBe(true);
    expect(showBrowserTabInChat({ ...blank, revealRequest: { id: "show", force: true } })).toBe(
      true,
    );
    expect(
      showBrowserTabInChat({
        ...blank,
        navStatus: { _tag: "Loading", title: "", url: "https://example.com" },
      }),
    ).toBe(true);
  });

  it("opens the newest real page even when an empty tab is more recent", () => {
    const page: PreviewSessionSnapshot = {
      ...blank,
      tabId: "report",
      updatedAt: "2026-12-15T08:29:00Z",
      navStatus: { _tag: "Success", url: "https://example.com", title: "Report" },
    };
    const visible = [page, blank].filter(showBrowserTabInChat);
    expect(visible).toHaveLength(1);
    expect(latestBrowserTab(visible)).toBe(page);
  });
});
