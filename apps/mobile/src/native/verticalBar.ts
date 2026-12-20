export type VerticalBarScreen = "list" | "chat";
export type VerticalBarReading = { readonly kind: string; readonly bottom: number };

/** UIKit may compress bar items back into the horizontal header. Keep
 * Search and the overflow menu there even when the edge is empty. */
export function verticalBarPlacement(id: string) {
  switch (id) {
    case "workspace-compose":
    case "workspace-settings":
    case "workspace-recent":
    case "thread-right-side-chat":
      return "verticalPreferred" as const;
    default:
      return "horizontalOnly" as const;
  }
}

/** On the inner display the limit rings move to the sidebar. UIKit still shares
 * the outer edge between the navigation bar and the two tabs. A 669 pt landscape
 * display can fit just three actions above those tabs when a Live Activity expands.
 * Keep the primary actions in reach and give the chat title its other shortcuts. */
const splitEdgeOrder = [
  "thread-left-sidebar",
  "thread-right-new-task",
  "thread-right-side-chat",
  "thread-right-more",
  "thread-find",
  "thread-media",
];
export function splitBarPlacement(id: string, height: number) {
  // Leave 309 pt above the group, 148 below, and two 12 pt glass group gaps.
  const slots = Math.floor((height - 309 - 148 - 24) / 54);
  const index = splitEdgeOrder.indexOf(id);
  return index >= 0 && index < slots ? ("verticalPreferred" as const) : ("horizontalOnly" as const);
}

/** New Chat or Back can finish at 306 pt with a Live Activity. Until UIKit
 * supplies frames for THIS screen, reserve 60 pt per additional button.
 * A navigation transition may still have a reading from the old screen. */
export function verticalBarClearance(
  screen: VerticalBarScreen,
  reading: VerticalBarReading | null,
) {
  const bottom = reading?.kind === screen ? reading.bottom : 0;
  return (
    (Number.isFinite(bottom) && bottom >= 210 ? bottom : 306 + (screen === "list" ? 120 : 60)) + 14
  );
}
