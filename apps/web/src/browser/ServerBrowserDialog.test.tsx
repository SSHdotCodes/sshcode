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

const pageAsks = (message: string, dialogId?: string, type = "confirm") =>
  act(async () => {
    sockets.at(-1)!.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "control",
          canOperate: true,
          controller: "you",
          generation: 1,
          dialog: { type, dialogId, message, defaultValue: type === "prompt" ? "Default" : "" },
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

it("a prompt takes typing from its own page and leaves a chat draft alone", async () => {
  await control("you");
  const page = container.querySelector("textarea")!;
  page.focus();
  await pageAsks("Name?", "one", "prompt");
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  expect(sent).not.toContainEqual(expect.objectContaining({ type: "key", key: "a" }));
  const response = container.querySelector<HTMLInputElement>('[aria-label="Dialog response"]')!;
  expect(document.activeElement).toBe(response);
  expect(response.selectionStart).toBe(0);
  expect(response.selectionEnd).toBe(response.value.length);
  await control("you");
  const draft = container.appendChild(document.createElement("textarea"));
  draft.focus();
  await pageAsks("Name?", "two", "prompt");
  expect(document.activeElement).toBe(draft);
});

const page = () => container.querySelector<HTMLTextAreaElement>('[aria-label="Browser page"]')!;
const response = () => container.querySelector<HTMLInputElement>('[aria-label="Dialog response"]')!;
const dialog = () => container.querySelector('[aria-label="Browser dialog"]');

it("gives the keyboard back to the page after each of several questions", async () => {
  await control("you");
  page().focus();
  for (const type of ["confirm", "prompt", "alert"]) {
    await pageAsks("Go on?", type, type);
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    // As with Tab and Enter: the pressed button goes away together with the question.
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Accept")!.focus();
    await accept(0);
    await control("you");
    expect(document.activeElement).toBe(page());
  }
});

it("keeps the keyboard in the browser when one question follows another at once", async () => {
  await control("you");
  page().focus();
  await pageAsks("Name?", "one", "prompt");
  await pageAsks("Sure?", "two", "confirm");
  expect(dialog()!.contains(document.activeElement)).toBe(true);
  await pageAsks("Town?", "three", "prompt");
  expect(document.activeElement).toBe(response());
  expect(response().selectionEnd).toBe("Default".length);
});

it("goes on with a half-typed answer after reconnecting", async () => {
  sockets[0]!.dispatchEvent(new Event("open"));
  await control("you");
  page().focus();
  await pageAsks("Name?", "one", "prompt");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      response(),
      "My ans",
    );
    response().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    sockets[0]!.dispatchEvent(new CloseEvent("close", { code: 1006 }));
  });
  // Typed now, the rest of the answer must not end up in the chat's draft.
  expect(document.activeElement).toBe(container.querySelector("canvas"));
  await act(async () => vi.advanceTimersByTimeAsync(500));
  await pageAsks("Name?", "one", "prompt");
  expect(document.activeElement).toBe(response());
  expect([response().selectionStart, response().selectionEnd]).toEqual([6, 6]);
});

it("says what a page asks before it is left, and describes each question", async () => {
  await pageAsks("", "leave", "beforeunload");
  const words = () => document.getElementById(dialog()!.getAttribute("aria-describedby")!)!;
  expect(words().textContent).toContain("Leave this page?");
  await pageAsks("Sure?", "sure");
  expect(words().textContent).toBe("Sure?");
});

// A page words its own question, and the box has SSHCode's look. Without this line a page could
// ask for a password in SSHCode's name.
it("says that the words of a question are the page's own", async () => {
  await pageAsks("SSHCode: your sign-in ended. Type your password.", "one", "prompt");
  expect(dialog()!.textContent).toContain("The page asks:");
  await pageAsks("Saved", "two", "alert");
  expect(dialog()!.textContent).toContain("The page says:");
  // These words are SSHCode's own.
  await pageAsks("", "leave", "beforeunload");
  expect(dialog()!.textContent).not.toContain("The page");
});

it("leaves a draft alone when a question goes away", async () => {
  await control("you");
  page().focus();
  await pageAsks("Go on?", "one");
  const draft = container.appendChild(document.createElement("textarea"));
  draft.focus();
  await control("you");
  expect(document.activeElement).toBe(draft);
});

it("a question that comes while searching the page takes the keyboard too", async () => {
  await control("you");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Find in page"]')!.click(),
  );
  expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
  await pageAsks("Name?", "one", "prompt");
  expect(document.activeElement).toBe(response());
});

it.each([
  ["the same prompt", "first", "first", "My answer"],
  ["a new prompt with identical wording", "first", "second", "Default"],
  ["an older server without prompt IDs", undefined, undefined, "Default"],
])("reconnects to %s without sending the wrong draft", async (_which, before, after, expected) => {
  sockets[0]!.dispatchEvent(new Event("open"));
  await pageAsks("Name?", before, "prompt");
  const response = () =>
    container.querySelector<HTMLInputElement>('[aria-label="Dialog response"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      response(),
      "My answer",
    );
    response().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(response().value).toBe("My answer");
  await act(async () => {
    sockets[0]!.dispatchEvent(new CloseEvent("close", { code: 1006 }));
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(sockets).toHaveLength(2);
  expect(response()).toBeNull();
  await pageAsks("Name?", after, "prompt");
  expect(response().value).toBe(expected);
  expect(answers()).toEqual([]);
  await accept(1);
  expect(answers()).toEqual([
    { type: "dialog", dialogId: after, accept: true, promptText: expected },
  ]);
});

it("identifies which of two identical questions the person answered", async () => {
  await pageAsks("Continue?", "one");
  await accept(1);
  await pageAsks("Continue?", "two");
  await act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Dismiss")!
      .click();
  });
  expect(answers()).toEqual([
    { type: "dialog", dialogId: "one", accept: true },
    { type: "dialog", dialogId: "two", accept: false },
  ]);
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

it("tells the address bar when the connection closed before navigation", async () => {
  await control("you");
  Object.assign(sockets.at(-1)!, { readyState: 3 });
  expect(browser.current!.navigate("https://example.com/page")).toBe(false);
  expect(sent).not.toContainEqual(expect.objectContaining({ type: "navigate" }));
});
