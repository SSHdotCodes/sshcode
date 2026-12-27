import type { PreviewSessionSnapshot } from "@t3tools/contracts";

/** The tab the agent touched last, the default when nothing is selected. */
export function latestBrowserTab(tabs: ReadonlyArray<PreviewSessionSnapshot>) {
  return tabs.reduce<PreviewSessionSnapshot | null>(
    (latest, tab) => (latest === null || tab.updatedAt > latest.updatedAt ? tab : latest),
    null,
  );
}

export function browserTabUrl(tab: PreviewSessionSnapshot) {
  return tab.navStatus._tag === "Idle" ? "" : tab.navStatus.url;
}

// An agent can leave an empty background tab behind after a preview. Don't
// reserve a row above the keyboard for it. Keep the full browser menu intact.
export function showBrowserTabInChat(tab: PreviewSessionSnapshot) {
  if (tab.automationOwner === undefined || tab.reveal || tab.revealRequest) return true;
  if (tab.navStatus._tag === "Idle") return false;
  return tab.navStatus._tag !== "Success" || tab.navStatus.url !== "about:blank";
}

export function browserTabTitle(tab: PreviewSessionSnapshot) {
  const title = browserPageTitle(tab);
  return tab.agentRecording ? `Recording · ${title}` : title;
}

function browserPageTitle(tab: PreviewSessionSnapshot) {
  if (tab.navStatus._tag === "Idle") return "New tab";
  if (tab.navStatus.title.trim()) return tab.navStatus.title;
  try {
    return new URL(tab.navStatus.url).host || tab.navStatus.url;
  } catch {
    return tab.navStatus.url;
  }
}
