import { AGENT_PAGE_FRAME_NAME } from "@t3tools/shared/htmlRender";
import type * as Electron from "electron";

const withoutFragment = (url: string) => url.split("#", 1)[0];

/**
 * Keeps a page an agent made in its frame. No document policy covers a page that leaves by itself,
 * and the address it leaves for could carry the chat's words out. Its links ask the app instead,
 * and it may still reload.
 */
export function keepAgentPagesInPlace(contents: Pick<Electron.WebContents, "on" | "mainFrame">) {
  const frames = new Set<number>();
  contents.on("will-frame-navigate", (event) => {
    const { frame, initiator } = event;
    if (event.isMainFrame || !frame) return;
    // The app names the frame before its page runs, and the page can rename it afterwards.
    if (frame.name === AGENT_PAGE_FRAME_NAME) frames.add(frame.frameTreeNodeId);
    if (
      frames.has(frame.frameTreeNodeId) &&
      initiator?.frameTreeNodeId !== contents.mainFrame.frameTreeNodeId &&
      withoutFragment(event.url) !== withoutFragment(frame.url)
    )
      event.preventDefault();
  });
}
