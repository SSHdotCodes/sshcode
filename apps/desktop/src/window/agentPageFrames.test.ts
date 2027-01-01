import { AGENT_PAGE_FRAME_NAME } from "@t3tools/shared/htmlRender";
import { expect, it } from "vite-plus/test";

import { keepAgentPagesInPlace } from "./agentPageFrames.ts";

const page = "http://127.0.0.1:3773/api/assets/1/Plan.html";

function makeWindow() {
  let listener: ((event: object) => void) | undefined;
  const app = { frameTreeNodeId: 1, name: "", url: "sshcode://app/" };
  keepAgentPagesInPlace({
    mainFrame: app,
    on: (name: string, listen: typeof listener) => {
      if (name === "will-frame-navigate") listener = listen;
    },
  } as never);
  return {
    app,
    allows: (frame: object | null, url: string, initiator: object | null, isMainFrame = false) => {
      let stopped = false;
      listener!({ frame, url, initiator, isMainFrame, preventDefault: () => (stopped = true) });
      return !stopped;
    },
  };
}

it("a page an agent made loads and reloads, and never leaves by itself", () => {
  const { app, allows } = makeWindow();
  const frame = { frameTreeNodeId: 2, name: AGENT_PAGE_FRAME_NAME, url: "" };
  expect(allows(frame, `${page}#theme`, app)).toBe(true);
  frame.url = `${page}#theme`;
  // What the page does to its name does not free it.
  frame.name = "other";
  expect(allows(frame, "https://example.com/?words", frame)).toBe(false);
  expect(allows(frame, "https://example.com/?words", null)).toBe(false);
  expect(allows(frame, `${page}?words`, { frameTreeNodeId: 3 })).toBe(false);
  expect(allows(frame, page, frame)).toBe(true);
  // The app shows another page in it.
  expect(allows(frame, "http://127.0.0.1:3773/api/assets/2/Next.html", app)).toBe(true);
});

it("leaves every other frame and the window itself alone", () => {
  const { app, allows } = makeWindow();
  const file = { frameTreeNodeId: 4, name: "", url: "http://127.0.0.1:3773/api/assets/3/a.html" };
  expect(allows(file, "http://127.0.0.1:3773/api/assets/3/b.html", file)).toBe(true);
  expect(allows(app, "https://example.com/", app, true)).toBe(true);
  expect(allows(null, "https://example.com/", null)).toBe(true);
});
