// @vitest-environment jsdom
import { EnvironmentId, type PreviewNavStatus } from "@t3tools/contracts";
import { act, createRef } from "react";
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

import { ServerBrowserSurface, type ServerBrowserHandle } from "./ServerBrowserSurface";

let root: Root;
let container: HTMLDivElement;
let sent: unknown[] = [];
const sockets: EventTarget[] = [];
const browser = createRef<ServerBrowserHandle>();

const show = (navStatus: PreviewNavStatus) =>
  act(async () =>
    root.render(
      <ServerBrowserSurface
        ref={browser}
        environmentId={EnvironmentId.make("tower")}
        threadId="thread"
        tabId="tab"
        navStatus={navStatus}
        visible
      />,
    ),
  );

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
  await show({ _tag: "Idle" });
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

const control = (controller: "agent" | "you") =>
  act(async () => {
    sockets.at(-1)!.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "control",
          canOperate: true,
          controller,
          generation: 1,
          dialog: null,
        }),
      }),
    );
  });

it("sends typing to the page opened from the address bar unless focus has moved on", async () => {
  await control("you");
  const url = "https://example.com";
  const page = container.querySelector("textarea")!;
  const address = container.appendChild(document.createElement("input"));
  address.focus();
  browser.current!.navigate(url);
  address.blur();
  await show({ _tag: "Loading", url, title: "" });
  expect(container.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(page);
  await show({ _tag: "Success", url, title: "Lunch" });
  expect(document.activeElement).toBe(page);
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  expect(sent.at(-1)).toMatchObject({ type: "key", action: "down", text: "a" });

  browser.current!.navigate(url);
  await show({ _tag: "Loading", url, title: "" });
  address.focus();
  await show({ _tag: "Success", url, title: "Lunch" });
  expect(document.activeElement).toBe(address);
});

it("takes focus off a draft when a viewer clicks a page they cannot type into", async () => {
  const draft = container.appendChild(document.createElement("textarea"));
  const canvas = container.querySelector("canvas")!;
  await control("agent");
  draft.focus();
  const point = (type: string) =>
    canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  point("pointermove");
  expect(document.activeElement).toBe(draft);
  const before = sent.length;
  point("pointerdown");
  point("mousedown");
  expect(document.activeElement).toBe(canvas);
  expect(sent).toHaveLength(before);
});

it("keeps focus in the browser if control is lost while typing in the page", async () => {
  await control("you");
  const page = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Browser page"]')!;
  page.focus();
  expect(document.activeElement).toBe(page);
  await control("agent");
  expect(document.activeElement).toBe(container.querySelector("canvas"));
  const draft = container.appendChild(document.createElement("textarea"));
  draft.focus();
  await control("agent");
  expect(document.activeElement).toBe(draft);
});

it("answers one question of the page for a double click, not the next one too", async () => {
  await pageAsks("Delete the file?");
  await accept(1);
  await pageAsks("Delete the whole folder too?");
  await accept(2);
  expect(answers()).toEqual([{ type: "dialog", accept: true }]);

  await accept(1);
  expect(answers()).toHaveLength(2);
});
