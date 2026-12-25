// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";

const ipc = vi.hoisted(() => ({
  listeners: new Map<string, (...args: unknown[]) => void>(),
  send: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcRenderer: {
    on: (channel: string, listener: (...args: unknown[]) => void) =>
      ipc.listeners.set(channel, listener),
    off: (channel: string) => ipc.listeners.delete(channel),
    send: ipc.send,
  },
}));
vi.mock("react-grab/primitives", () => ({ getElementContext: async () => null }));

let shadow: ShadowRoot;
const attachShadow = Element.prototype.attachShadow;

beforeAll(async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init) {
    shadow = attachShadow.call(this, init);
    return shadow;
  });
  await import("./PickPreload.ts");
});
beforeEach(() => {
  document.body.innerHTML = '<input id="page-field"><button id="page-button">Page</button>';
  // jsdom draws nothing, so it finds no element under a point.
  document.elementsFromPoint = () => [];
  ipc.send.mockClear();
  ipc.listeners.get(START_PICK_CHANNEL)!(undefined, undefined, true);
});
afterEach(() => {
  ipc.listeners.get(CANCEL_PICK_CHANNEL)?.();
});

const comment = () => shadow.querySelector("textarea")!;
const key = (type: string, options: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent(type, {
    key: "a",
    bubbles: true,
    composed: true,
    cancelable: true,
    ...options,
  });
  comment().dispatchEvent(event);
  return event;
};

describe("preview annotation event isolation", () => {
  it("hides comment keys from page capture listeners while preserving normal editing", () => {
    const page = vi.fn();
    window.addEventListener("keydown", page, true);
    window.addEventListener("keypress", page, true);
    window.addEventListener("keyup", page, true);
    try {
      comment().focus();
      for (const type of ["keydown", "keypress", "keyup"]) {
        expect(key(type).defaultPrevented).toBe(false);
      }
      expect(page).not.toHaveBeenCalled();
      document
        .querySelector("#page-button")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "v", bubbles: true }));
      expect(page).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", page, true);
      window.removeEventListener("keypress", page, true);
      window.removeEventListener("keyup", page, true);
    }
  });

  it("keeps Enter submission, Shift+Enter, composition and Escape behavior", () => {
    comment().focus();
    expect(key("keydown", { key: "Enter", shiftKey: true }).defaultPrevented).toBe(false);
    expect(key("keydown", { key: "Enter", isComposing: true }).defaultPrevented).toBe(false);
    expect(key("keydown", { key: "Enter" }).defaultPrevented).toBe(true);
    expect(key("keydown", { key: "Enter", metaKey: true }).defaultPrevented).toBe(true);
    expect(key("keydown", { key: "Escape" }).defaultPrevented).toBe(true);
    expect(document.querySelector("[data-t3code-annotation-ui]")).toBeNull();
  });

  it.each(["pointerdown", "focusin", "focusout", "wheel", "touchstart", "touchmove"])(
    "keeps overlay %s away from document dialog and scroll handlers",
    (type) => {
      const page = vi.fn();
      const overlay = vi.fn();
      document.addEventListener(type, page);
      comment().addEventListener(type, overlay);
      try {
        comment().dispatchEvent(
          new Event(type, { bubbles: true, composed: true, cancelable: true }),
        );
        expect(overlay).toHaveBeenCalledOnce();
        expect(page).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener(type, page);
      }
    },
  );

  it("keeps the tool keys from the page and leaves browser shortcuts alone", () => {
    const page = vi.fn();
    const button = document.querySelector("#page-button")!;
    const press = (options: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...options });
      button.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const tool = () => document.documentElement.getAttribute("data-t3code-annotation-tool");
    document.addEventListener("keydown", page);
    try {
      expect(press({ key: "e" })).toBe(true);
      expect(tool()).toBe("erase");
      expect(press({ key: "D" })).toBe(true);
      expect(tool()).toBe("draw");
      expect(page).not.toHaveBeenCalled();
      expect(press({ key: "r", metaKey: true })).toBe(false);
      expect(press({ key: "v", ctrlKey: true })).toBe(false);
      expect(press({ key: "x" })).toBe(false);
      expect(tool()).toBe("draw");
      expect(page).toHaveBeenCalledTimes(3);
    } finally {
      document.removeEventListener("keydown", page);
    }
  });

  it.each(["click", "dblclick"])("keeps a %s on the page from the page", (type) => {
    const page = vi.fn();
    document.addEventListener(type, page);
    try {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true });
      document.querySelector("#page-button")!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(page).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener(type, page);
    }
  });

  it("finishes a drawing when a tool key is pressed before the button is let go", () => {
    const pointer = (type: string, clientX: number) =>
      document.body.dispatchEvent(
        new PointerEvent(type, { bubbles: true, button: 0, clientX, clientY: 50 }),
      );
    const press = (key: string) =>
      document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
    press("d");
    pointer("pointerdown", 10);
    pointer("pointermove", 40);
    press("v");
    pointer("pointerup", 40);
    // Left behind, it stayed on the page and in the picture, and Erase could not take it away.
    press("e");
    expect(shadow.querySelectorAll("[data-stroke-id]")).toHaveLength(1);
    pointer("pointerdown", 20);
    expect(shadow.querySelectorAll("[data-stroke-id]")).toHaveLength(0);
  });

  it("stays open when Escape only drops a word an input method converts", () => {
    comment().focus();
    expect(key("keydown", { key: "Escape", isComposing: true }).defaultPrevented).toBe(false);
    expect(document.querySelector("[data-t3code-annotation-ui]")).not.toBeNull();
  });

  it("hides focus leaving the page for the overlay from page dialog handlers", () => {
    const page = vi.fn();
    document.addEventListener("focusout", page);
    try {
      document.querySelector("#page-field")!.dispatchEvent(
        new FocusEvent("focusout", {
          bubbles: true,
          relatedTarget: document.querySelector("[data-t3code-annotation-ui]"),
        }),
      );
      expect(page).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("focusout", page);
    }
  });
});

it.each([
  {
    scrolled: false,
    rect: { x: 40, y: 60, width: 200, height: 120 },
    crop: { x: 20, y: 40, width: 240, height: 160 },
  },
  // The last rect would point at whatever now sits there, so no crop beats a wrong one.
  { scrolled: true, rect: { x: 0, y: 0, width: 0, height: 0 }, crop: null },
])(
  "submits a replaced element's last rect unless the page scrolled ($scrolled)",
  async ({ scrolled, rect, crop }) => {
    const card = document.body.appendChild(document.createElement("div"));
    const pickedRect = new DOMRect(40, 60, 200, 120);
    // Browsers report a detached element at 0x0 in the corner.
    vi.spyOn(card, "getBoundingClientRect").mockImplementation(() =>
      card.isConnected ? pickedRect : new DOMRect(),
    );
    document.elementsFromPoint = () => [card];

    card.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
    );
    // A polling page re-renders while the comment is written and replaces the picked node.
    card.replaceWith(document.createElement("div"));
    if (scrolled) window.dispatchEvent(new Event("scroll"));
    const attach = Array.from(shadow.querySelectorAll("button")).find(
      (button) => button.textContent === "Attach",
    );
    if (!attach) throw new Error("Attach button not found");
    attach.click();

    await vi.waitFor(() =>
      expect(ipc.send.mock.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(
        true,
      ),
    );
    const [, annotation, screenshotRect] =
      ipc.send.mock.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
    expect((annotation as { elements: Array<{ rect: unknown }> }).elements[0]?.rect).toEqual(rect);
    expect(screenshotRect).toEqual(crop);
  },
);

it("selects an embedded frame, which passes the pointer on while annotating", async () => {
  const frame = document.body.appendChild(document.createElement("iframe"));
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 20, 300, 200));
  const shield = [...document.querySelectorAll("style")].find((style) =>
    style.textContent.includes("iframe"),
  )!;
  // As in Chrome: what lets the pointer through is not found at a point either.
  document.elementsFromPoint = () => (shield.disabled ? [frame] : [document.body]);
  document.body.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 100, clientY: 100 }),
  );
  expect(shield.disabled).toBe(false);
  comment().focus();
  key("keydown", { key: "Enter" });
  await vi.waitFor(() => expect(ipc.send).toHaveBeenCalled());
  expect(ipc.send.mock.calls[0]![1]).toMatchObject({
    elements: [{ element: { tagName: "iframe" } }],
  });
  ipc.listeners.get(CANCEL_PICK_CHANNEL)?.();
  expect(shield.isConnected).toBe(false);
});

it("leaves out what is not shown when a region selects elements", async () => {
  document.body.innerHTML = "<p id=shown>text</p><a id=menu>closed menu</a>";
  for (const element of document.body.children) {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 20, 40, 10));
    // jsdom has no layout and so no `checkVisibility`.
    element.checkVisibility = (options) =>
      element.id === "shown" || options?.visibilityProperty !== true;
  }
  document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "r" }));
  for (const [type, at] of [
    ["pointerdown", 10],
    ["pointerup", 90],
  ] as const)
    document.body.dispatchEvent(
      new PointerEvent(type, { bubbles: true, button: 0, clientX: at, clientY: at }),
    );
  comment().focus();
  key("keydown", { key: "Enter" });
  await vi.waitFor(() =>
    expect(ipc.send.mock.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
  );
  const annotation = ipc.send.mock.calls.find(
    ([channel]) => channel === ELEMENT_PICKED_CHANNEL,
  )![1];
  expect(annotation).toMatchObject({ elements: [{ element: { tagName: "p" } }], regions: [] });
});

it("drops a straddling surrogate pair when falling back to outerHTML preview", async () => {
  const card = document.body.appendChild(document.createElement("div"));
  card.textContent = `${"a".repeat(494)}🚀tail`;
  document.elementsFromPoint = () => [card];
  card.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );
  const attach = Array.from(shadow.querySelectorAll("button")).find(
    (button) => button.textContent === "Attach",
  );
  if (!attach) throw new Error("Attach button not found");
  attach.click();

  await vi.waitFor(() =>
    expect(ipc.send.mock.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
  );
  const [, annotation] =
    ipc.send.mock.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
  const element = (
    annotation as { elements: Array<{ element: { htmlPreview?: string } }> } | undefined
  )?.elements[0]?.element;

  expect(card.outerHTML.charCodeAt(499)).toBe(0xd83d);
  expect(element?.htmlPreview).toBe(card.outerHTML.slice(0, 499));
});

it("moves a region and a drawing with what they mark when the page scrolls", async () => {
  const card = document.body.appendChild(document.createElement("div"));
  let top = 100;
  vi.spyOn(card, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 300, 200));
  document.elementsFromPoint = () => [card];
  const pointer = (type: string, clientX: number, clientY: number) =>
    document.body.dispatchEvent(
      new PointerEvent(type, { bubbles: true, button: 0, clientX, clientY }),
    );
  const button = (label: string) =>
    [...shadow.querySelectorAll("button")].find((entry) => entry.textContent === label)!;
  button("Region").click();
  pointer("pointerdown", 10, 110);
  pointer("pointerup", 60, 150);
  button("Draw").click();
  pointer("pointerdown", 100, 120);
  pointer("pointermove", 130, 140);
  pointer("pointerup", 130, 140);
  top = 40;
  window.dispatchEvent(new Event("scroll"));
  button("Attach").click();

  await vi.waitFor(() =>
    expect(ipc.send.mock.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
  );
  const annotation = ipc.send.mock.calls.find(
    ([channel]) => channel === ELEMENT_PICKED_CHANNEL,
  )![1];
  expect(annotation).toMatchObject({
    regions: [{ rect: { x: 10, y: 50, width: 50, height: 40 } }],
    strokes: [
      {
        points: [
          { x: 100, y: 60 },
          { x: 130, y: 80 },
        ],
      },
    ],
  });
  expect(shadow.querySelector("[data-stroke-id]")!.getAttribute("d")).toBe("M 100 60 L 130 80");
});

it("shows the element's own colours in the colour pickers", () => {
  // jsdom has no canvas; a browser's turns any colour into the four bytes of a pixel.
  let pixel: ReadonlyArray<number> = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    set fillStyle(color: string) {
      pixel = (/^rgb\((.*)\)$/.exec(color)?.[1] ?? "255,255,255").split(",").map(Number);
    },
    fillRect: () => {},
    getImageData: () => ({ data: pixel }),
  } as unknown as null);
  const button = document.querySelector<HTMLElement>("#page-button")!;
  button.style.cssText = "color: rgb(1, 2, 255); background-color: rgb(16, 32, 48)";
  document.elementsFromPoint = () => [button];
  button.dispatchEvent(
    new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
  );
  shadow.querySelector<HTMLElement>("[aria-label='Expand annotation editor']")!.click();
  const picker = (label: string) =>
    shadow.querySelector<HTMLInputElement>(`input[type=color][aria-label='${label}']`)!.value;
  expect(picker("Text color")).toBe("#0102ff");
  expect(picker("Background")).toBe("#102030");
});

describe("preview annotation leaves the page as it was", () => {
  const setPadding = (value: string) => {
    const field = [...shadow.querySelectorAll("label")].find(
      (label) => label.querySelector("span")?.textContent === "Padding",
    )!;
    const input = field.querySelector("input")!;
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };

  it("puts back single sides and priorities a style change replaced", () => {
    const button = document.querySelector<HTMLElement>("#page-button")!;
    button.style.cssText = "padding-left: 20px; padding-top: 3px !important; color: red;";
    document.elementsFromPoint = () => [button];
    button.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
    );
    setPadding("nonsense");
    setPadding("5px");
    setPadding("6px");
    expect(button.style.paddingLeft).toBe("6px");
    ipc.listeners.get(CANCEL_PICK_CHANNEL)?.();
    expect(button.style.paddingLeft).toBe("20px");
    expect(button.style.paddingTop).toBe("3px");
    expect(button.style.getPropertyPriority("padding-top")).toBe("important");
    expect(button.style.paddingRight).toBe("");
    expect(button.style.color).toBe("red");
  });

  it("draws strokes in page pixels, whatever size the window had at the start", () => {
    expect(shadow.querySelector("svg[width='100%']")!.hasAttribute("viewBox")).toBe(false);
  });
});
