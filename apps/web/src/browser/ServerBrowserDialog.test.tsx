// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const access = vi.hoisted(() => ({
  httpBase: "http://test",
  wsBase: "ws://test",
  query: {},
  credentials: true,
}));
vi.mock("~/state/previewStream", () => ({
  usePreviewStreamAccess: () => access,
  refreshPreviewStreamAccess: () => undefined,
}));
vi.mock("~/lib/observeResize", () => ({
  observeResize: (_element: Element, callback: () => void) => {
    callback();
    return () => undefined;
  },
}));

import { ServerBrowserSurface } from "./ServerBrowserSurface";

let root: Root;
let container: HTMLDivElement;
let sent: unknown[] = [];
const sockets: EventTarget[] = [];

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sent = [];
  sockets.length = 0;
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        super();
        sockets.push(this);
      }
      send(message: string) {
        sent.push(JSON.parse(message));
      }
      close() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 600),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("tower")}
        threadId="thread"
        tabId="tab"
        visible
      />,
    ),
  );
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const pageAsks = (message: string) =>
  act(async () => {
    sockets.at(-1)!.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "control",
          canOperate: true,
          controller: "you",
          generation: 1,
          dialog: { type: "confirm", message, defaultValue: "" },
        }),
      }),
    );
  });
const accept = (detail: number) =>
  act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Accept")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  });
const answers = () => sent.filter((message) => (message as { type: string }).type === "dialog");

it("answers one question of the page for a double click, not the next one too", async () => {
  await pageAsks("Delete the file?");
  await accept(1);
  await pageAsks("Delete the whole folder too?");
  await accept(2);
  expect(answers()).toEqual([{ type: "dialog", accept: true }]);

  await accept(1);
  expect(answers()).toHaveLength(2);
});
