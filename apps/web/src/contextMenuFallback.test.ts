import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { dismissContextMenu, showContextMenuFallback } from "./contextMenuFallback";

type FakeListener = (event: FakeDomEvent) => void;

class FakeDomEvent {
  defaultPrevented = false;

  constructor(
    readonly type: string,
    init: Record<string, unknown> = {},
  ) {
    Object.assign(this, init);
  }

  preventDefault() {
    this.defaultPrevented = true;
  }
}

class FakeElement {
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  style: Record<string, string> & { cssText?: string } = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  className = "";
  disabled = false;
  focused = false;
  type = "";
  private textValue = "";
  private readonly listeners = new Map<string, FakeListener[]>();

  constructor(readonly tagName: string) {}

  get isConnected() {
    let current: FakeElement | null = this;
    while (current?.parent) {
      current = current.parent;
    }
    return current?.tagName === "body";
  }

  appendChild(child: FakeElement) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parent) {
      return;
    }
    const index = this.parent.children.indexOf(this);
    if (index >= 0) {
      this.parent.children.splice(index, 1);
    }
    this.parent = null;
  }

  addEventListener(type: string, listener: FakeListener) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  hasAttribute(name: string) {
    return this.attributes.has(name);
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  dispatchEvent(event: FakeDomEvent) {
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener(event);
    }
    return true;
  }

  click() {
    this.dispatchEvent(new FakeDomEvent("click"));
  }

  focus() {
    const fakeDocument = document as unknown as FakeDocument;
    if (fakeDocument.activeElement === this) {
      return;
    }
    fakeDocument.activeElement?.blur();
    fakeDocument.activeElement = this;
    this.focused = true;
    this.dispatchEvent(new FakeDomEvent("focus"));
  }

  blur() {
    const fakeDocument = document as unknown as FakeDocument;
    if (fakeDocument.activeElement === this) {
      fakeDocument.activeElement = null;
    }
    this.focused = false;
    this.dispatchEvent(new FakeDomEvent("blur"));
  }

  set textContent(value: string) {
    this.textValue = value;
  }

  get textContent() {
    return `${this.textValue}${this.children.map((child) => child.textContent).join("")}`;
  }

  querySelectorAll(tagName: string): FakeElement[] {
    const matches: FakeElement[] = [];
    if (this.tagName === tagName) {
      matches.push(this);
    }
    for (const child of this.children) {
      matches.push(...child.querySelectorAll(tagName));
    }
    return matches;
  }

  getBoundingClientRect() {
    const left = Number.parseInt(this.style.left ?? "0", 10) || 0;
    const top = Number.parseInt(this.style.top ?? "0", 10) || 0;
    const width = this.tagName === "div" ? 180 : 140;
    const height = this.tagName === "div" ? 120 : 28;
    return {
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
    };
  }
}

class FakeBody extends FakeElement {
  private html = "";

  constructor() {
    super("body");
  }

  set innerHTML(value: string) {
    this.html = value;
    this.children = [];
  }

  get innerHTML() {
    return this.html;
  }
}

class FakeDocument {
  body = new FakeBody();
  activeElement: FakeElement | null = null;
  private readonly listeners = new Map<string, FakeListener[]>();

  createElement(tagName: string) {
    return new FakeElement(tagName);
  }

  addEventListener(type: string, listener: FakeListener) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(type: string, listener: FakeListener) {
    const existing = this.listeners.get(type);
    if (!existing) {
      return;
    }
    const index = existing.indexOf(listener);
    if (index >= 0) {
      existing.splice(index, 1);
    }
  }

  press(key: string, repeat = false) {
    const event = new FakeDomEvent("keydown", { key, repeat });
    const focused = this.activeElement;
    for (const listener of this.listeners.get("keydown") ?? []) {
      listener(event);
    }
    // Enter on a focused button activates it on each uncancelled keydown.
    if (key === "Enter" && !event.defaultPrevented) focused?.click();
  }

  querySelectorAll(tagName: string) {
    return this.body.querySelectorAll(tagName);
  }
}

function findButton(label: string): FakeElement | undefined {
  return (document as unknown as FakeDocument)
    .querySelectorAll("button")
    .find((button) => button.textContent.includes(label));
}

beforeEach(() => {
  vi.stubGlobal("document", new FakeDocument());
  vi.stubGlobal("HTMLElement", FakeElement);
  const windowListeners = new Map<string, FakeListener[]>();
  vi.stubGlobal("window", {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type: string, listener: FakeListener) {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    removeEventListener(type: string, listener: FakeListener) {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event: FakeDomEvent) {
      for (const listener of windowListeners.get(event.type) ?? []) {
        listener(event);
      }
      return true;
    },
  });
  vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
    callback(0);
    return 0;
  });
  vi.stubGlobal(
    "MouseEvent",
    class extends FakeDomEvent {
      constructor(type: string, init: Record<string, unknown> = {}) {
        super(type, init);
      }
    },
  );
  vi.stubGlobal(
    "KeyboardEvent",
    class extends FakeDomEvent {
      constructor(type: string, init: Record<string, unknown> = {}) {
        super(type, init);
      }
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("showContextMenuFallback", () => {
  it("renders one separator between menu sections", async () => {
    const selectionPromise = showContextMenuFallback([
      { id: "rename", label: "Rename" },
      { id: "archive", label: "Archive", separatorBefore: true },
    ]);
    const separators = (document as unknown as FakeDocument)
      .querySelectorAll("div")
      .filter((element) => element.dataset.contextMenuSeparator === "true");

    expect(separators).toHaveLength(1);
    expect(separators[0]?.attributes.get("role")).toBe("separator");
    dismissContextMenu();
    await expect(selectionPromise).resolves.toBeNull();
  });

  it("resolves a clicked flat menu item", async () => {
    const selectionPromise = showContextMenuFallback([
      { id: "rename", label: "Rename" },
      { id: "delete", label: "Delete", destructive: true },
    ]);

    const renameButton = findButton("Rename");
    expect(renameButton).toBeTruthy();
    renameButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await expect(selectionPromise).resolves.toBe("rename");
  });

  it("ignores a click from the gesture that opened the menu", async () => {
    let enablePointerSelection: ((time: number) => void) | undefined;
    vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
      enablePointerSelection = callback;
      return 0;
    });

    const selectionPromise = showContextMenuFallback([{ id: "rename", label: "Rename" }]);
    const renameButton = findButton("Rename");

    renameButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    enablePointerSelection?.(0);
    renameButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await expect(selectionPromise).resolves.toBe("rename");
  });

  it("opens nested submenus and resolves the clicked leaf id", async () => {
    const selectionPromise = showContextMenuFallback([
      {
        id: "rename:submenu",
        label: "Rename project",
        children: [
          { id: "rename:project-a", label: "/tmp/project-a" },
          { id: "rename:project-b", label: "/tmp/project-b" },
        ],
      },
    ]);

    const parentButton = findButton("Rename project");
    expect(parentButton).toBeTruthy();
    parentButton?.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));

    const childButton = findButton("/tmp/project-b");
    expect(childButton).toBeTruthy();
    childButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await expect(selectionPromise).resolves.toBe("rename:project-b");
  });

  it.each(["action", "submenu"] as const)(
    "Enter cannot choose a scrolled-away %s and keyboard navigation still works",
    async (kind) => {
      const doc = document as unknown as FakeDocument;
      const selection = showContextMenuFallback([
        {
          id: "remove",
          label: "Remove",
          ...(kind === "submenu" ? { children: [{ id: "all", label: "All files" }] } : {}),
        },
        { id: "keep", label: "Keep" },
      ]);
      const first = findButton("Remove")!;
      const panel = first.parent!;
      if (kind === "submenu") doc.press("ArrowRight");
      first.style.top = "-28px";
      panel.dispatchEvent(new FakeDomEvent("scroll"));
      doc.press("Enter");
      doc.press("End");
      doc.press("Enter");
      await expect(selection).resolves.toBe("keep");
    },
  );

  it("keeps Enter on a choice still visible after scrolling", async () => {
    const doc = document as unknown as FakeDocument;
    const selection = showContextMenuFallback([{ id: "keep", label: "Keep" }]);
    const button = findButton("Keep")!;
    button.style.top = "60px";
    button.parent!.dispatchEvent(new FakeDomEvent("scroll"));
    doc.press("Enter");
    await expect(selection).resolves.toBe("keep");
  });

  it("holding Enter opens a submenu without choosing its first action", async () => {
    const doc = document as unknown as FakeDocument;
    const selection = showContextMenuFallback([
      {
        id: "snooze",
        label: "Snooze",
        children: [
          { id: "hour", label: "One hour" },
          { id: "day", label: "Tomorrow" },
        ],
      },
    ]);
    doc.press("Enter");
    expect(doc.activeElement?.textContent).toBe("One hour");
    doc.press("Enter", true);
    doc.press("ArrowDown", true);
    doc.press("Enter");
    await expect(selection).resolves.toBe("day");
  });

  it("jumps to the first and last enabled choices in the current menu", async () => {
    const doc = document as unknown as FakeDocument;
    const selection = showContextMenuFallback([
      { id: "start", label: "Start" },
      {
        id: "choices",
        label: "Choices",
        children: [
          { id: "off", label: "Off", disabled: true },
          { id: "a", label: "First" },
          { id: "b", label: "Last" },
          { id: "off-end", label: "Off too", disabled: true },
        ],
      },
      { id: "unavailable", label: "Unavailable", disabled: true },
    ]);
    doc.press("End");
    expect(doc.activeElement?.textContent).toBe("Choices");
    doc.press("ArrowRight");
    doc.press("End");
    expect(doc.activeElement?.textContent).toBe("Last");
    doc.press("Home");
    expect(doc.activeElement?.textContent).toBe("First");
    doc.press("ArrowLeft");
    doc.press("Home");
    doc.activeElement?.click();
    await expect(selection).resolves.toBe("start");
  });

  it("reaches either peer by keyboard and restores focus after selecting its action", async () => {
    const doc = document as unknown as FakeDocument;
    const invoker = doc.body.appendChild(doc.createElement("button"));
    invoker.focus();
    const selection = showContextMenuFallback([
      { id: "disabled", label: "Unavailable", disabled: true },
      {
        id: "links",
        label: "Linked chats",
        children: ["First", "Second"].map((peer) => ({
          id: peer,
          label: peer,
          children: [{ id: `open:${peer}`, label: `Open ${peer}` }],
        })),
      },
    ]);
    expect(doc.activeElement?.textContent).toBe("Linked chats");
    doc.press("ArrowRight");
    expect(doc.activeElement?.textContent).toBe("First");
    doc.press("ArrowDown");
    expect(doc.activeElement?.textContent).toBe("Second");
    doc.press("ArrowRight");
    expect(doc.activeElement?.textContent).toBe("Open Second");
    doc.press("ArrowLeft");
    expect(doc.activeElement?.textContent).toBe("Second");
    doc.press("ArrowRight");
    doc.activeElement?.click();
    await expect(selection).resolves.toBe("open:Second");
    expect(doc.activeElement).toBe(invoker);
  });

  it("opens and focuses nested submenus when the parent is activated", async () => {
    const invoker = (document as unknown as FakeDocument).createElement("button");
    (document as unknown as FakeDocument).body.appendChild(invoker);
    invoker.focus();
    const selectionPromise = showContextMenuFallback([
      {
        id: "copy:submenu",
        label: "Copy",
        children: [
          { id: "copy:path", label: "Path" },
          { id: "copy:branch", label: "Branch" },
        ],
      },
    ]);

    const parentButton = findButton("Copy");
    expect(parentButton).toBeTruthy();
    expect(parentButton?.attributes.get("aria-haspopup")).toBe("menu");
    expect(parentButton?.attributes.get("aria-expanded")).toBe("false");
    parentButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(parentButton?.attributes.get("aria-expanded")).toBe("true");

    const childButton = findButton("Path");
    const siblingButton = findButton("Branch");
    expect(childButton).toBeTruthy();
    expect(siblingButton).toBeTruthy();
    expect(childButton?.focused).toBe(true);
    expect(childButton?.style.background).toBe("var(--accent)");
    expect(childButton?.style.color).toBe("var(--contrast-accent-foreground)");
    siblingButton?.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    expect(childButton?.focused).toBe(false);
    expect(childButton?.style.background).toBe("transparent");
    expect(siblingButton?.focused).toBe(true);
    expect(siblingButton?.style.background).toBe("var(--accent)");
    siblingButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await expect(selectionPromise).resolves.toBe("copy:branch");
    expect(invoker.focused).toBe(true);
  });

  it("keeps a flipped submenu to the left of its parent after the next animation frame", async () => {
    const rafQueue: Array<(time: number) => void> = [];
    vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
      rafQueue.push(callback);
      return rafQueue.length;
    });
    const fakeWindow = window as unknown as { innerWidth: number; innerHeight: number };
    fakeWindow.innerWidth = 700;
    fakeWindow.innerHeight = 560;

    const selectionPromise = showContextMenuFallback(
      [
        {
          id: "copy:submenu",
          label: "Copy",
          children: [{ id: "copy:path", label: "Path" }],
        },
      ],
      { x: 560, y: 40 },
    );
    while (rafQueue.length > 0) rafQueue.shift()?.(0);

    const parentButton = findButton("Copy")!;
    // Simulate parent button sitting near the right edge of the 700px window.
    parentButton.style.left = "520px";
    parentButton.style.top = "44px";
    parentButton.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    while (rafQueue.length > 0) rafQueue.shift()?.(0);

    const menus = (document as unknown as FakeDocument)
      .querySelectorAll("div")
      .filter((el) => el.attributes.get("role") === "menu");
    const submenu = menus[1];
    expect(submenu).toBeDefined();
    // Submenu (180px wide) must sit to the left of the parent button (left=520 -> 520-180-4 = 336),
    // not jump back over the parent at 700-180-4 = 516.
    expect(Number.parseInt(submenu!.style.left ?? "0", 10)).toBeLessThanOrEqual(520 - 180);

    dismissContextMenu();
    await expect(selectionPromise).resolves.toBeNull();
  });

  it("re-clamps open menus inside the viewport when the window shrinks", async () => {
    const fakeWindow = window as unknown as {
      innerWidth: number;
      innerHeight: number;
      dispatchEvent: (event: FakeDomEvent) => boolean;
    };
    const selectionPromise = showContextMenuFallback(
      [
        { id: "rename", label: "Rename" },
        { id: "delete", label: "Delete" },
      ],
      { x: 420, y: 420 },
    );

    const menu = (document as unknown as FakeDocument)
      .querySelectorAll("div")
      .find((el) => el.attributes.get("role") === "menu");
    expect(menu).toBeDefined();
    expect(Number.parseInt(menu!.style.top ?? "0", 10)).toBe(420);

    fakeWindow.innerWidth = 500;
    fakeWindow.innerHeight = 460;
    fakeWindow.dispatchEvent(new FakeDomEvent("resize"));

    const rect = menu!.getBoundingClientRect();
    expect(rect.right).toBeLessThanOrEqual(500 - 4);
    expect(rect.bottom).toBeLessThanOrEqual(460 - 4);

    dismissContextMenu();
    await expect(selectionPromise).resolves.toBeNull();
  });
});

describe("dismissContextMenu", () => {
  it("resolves an open menu with null", async () => {
    const selectionPromise = showContextMenuFallback([
      { id: "rename", label: "Rename" },
      { id: "delete", label: "Delete" },
    ]);
    expect(findButton("Rename")).toBeTruthy();

    dismissContextMenu();

    await expect(selectionPromise).resolves.toBeNull();
    expect(findButton("Rename")).toBeUndefined();
  });

  it("is a no-op when no menu is open", async () => {
    dismissContextMenu();
    expect(findButton("Rename")).toBeUndefined();
  });

  it("dismisses the prior menu when a new one opens", async () => {
    const firstPromise = showContextMenuFallback([{ id: "first", label: "First" }]);
    expect(findButton("First")).toBeTruthy();

    const secondPromise = showContextMenuFallback([{ id: "second", label: "Second" }]);

    await expect(firstPromise).resolves.toBeNull();
    expect(findButton("First")).toBeUndefined();
    expect(findButton("Second")).toBeTruthy();

    dismissContextMenu();
    await expect(secondPromise).resolves.toBeNull();
  });
});
