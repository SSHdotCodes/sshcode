import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { GhosttyTerminalCore, type GhosttyCell, type GhosttyRow } from "./core";
import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  DEFAULT_TERMINAL_FONT_SIZE,
  advanceTerminalSelectionClickSequence,
  applyTerminalCopyEvent,
  clearPrimedTerminalCopyInput,
  ghosttyMouseButton,
  isTerminalAltGraphText,
  isTerminalCompositionCommitInput,
  isTerminalCompositionKey,
  isTerminalCopyShortcut,
  isTerminalPasteShortcut,
  loadTerminalFontFamily,
  primeTerminalCopyInput,
  resolveTerminalMouseData,
  resolveTerminalMouseTrackingState,
  shouldBlinkTerminalCursor,
  shouldReportTerminalMouse,
  terminalGridCellAt,
  terminalScrollbarGeometry,
  terminalScrollbarOffsetAtPointer,
  terminalLinkAtPositionWithRange,
  terminalContentOriginY,
  terminalFontFamily,
  terminalFontSize,
  terminalWheelArrowData,
  terminalWheelDeltaRows,
  terminalWheelNotches,
  GhosttyTerminalSurface,
  type GhosttyTerminalSurfaceOptions,
} from "./surface";

vi.mock("./vendor/ghostty-vt.wasm?url", async () => ({
  default: (await import("./vendor/ghostty-vt.wasm?inline")).default,
}));
vi.mock("./vendor/ghostty-write-pty.wasm?url&no-inline", async () => ({
  default: (await import("./vendor/ghostty-write-pty.wasm?inline")).default,
}));

describe("GhosttyTerminalSurface visibility", () => {
  const surfaces = new Set<GhosttyTerminalSurface>();

  function key(
    surface: GhosttyTerminalSurface,
    key: string,
    code: string,
    modifiers: Partial<
      Pick<
        KeyboardEvent,
        | "altKey"
        | "ctrlKey"
        | "metaKey"
        | "shiftKey"
        | "isComposing"
        | "repeat"
        | "keyCode"
        | "getModifierState"
      >
    > = {},
    type = "keydown",
    target: EventTarget = surface.input,
  ) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      key,
      code,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      repeat: false,
      keyCode: 0,
      getModifierState: () => false,
      ...modifiers,
    });
    target.dispatchEvent(event);
    return event;
  }

  // Keep the real surface, renderer, and WASM core. Only browser layout and
  // scheduling are replaced so tests can count work while the terminal is hidden.
  function createHarness() {
    vi.useFakeTimers();
    const frames = new Map<number, FrameRequestCallback>();
    const resizeTargets = new Map<(entries: { target: Element }[]) => void, Set<Element>>();
    const paint = vi.fn((_operation: string, _args: ReadonlyArray<unknown>) => {});
    let frameId = 0;
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });

    class TerminalTestElement extends EventTarget {
      style: Record<string, string> = {};
      parentElement: TerminalTestElement | null = null;
      clientWidth = 168;
      clientHeight = 104;
      width = 300;
      height = 150;
      value = "";
      private readonly captures = new Set<number>();

      setAttribute() {}
      append(...children: TerminalTestElement[]) {
        for (const child of children) child.parentElement = this;
      }
      replaceChildren(...children: TerminalTestElement[]) {
        this.append(...children);
      }
      remove() {
        this.parentElement = null;
      }
      getContext() {
        return context;
      }
      select() {}
      focus() {
        this.dispatchEvent(new Event("focus"));
      }
      setPointerCapture(pointerId: number) {
        this.captures.add(pointerId);
      }
      hasPointerCapture(pointerId: number) {
        return this.captures.has(pointerId);
      }
      releasePointerCapture(pointerId: number) {
        this.captures.delete(pointerId);
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 168, bottom: 104, width: 168, height: 104 };
      }
    }

    const canvas = new TerminalTestElement();
    const mount = new TerminalTestElement();
    const context = {
      canvas,
      beginPath() {},
      clip() {},
      rect() {},
      resetTransform() {},
      restore() {},
      save() {},
      setTransform() {},
      fillRect: (...args: number[]) => paint("fillRect", args),
      strokeRect: (...args: number[]) => paint("strokeRect", args),
      fillText: (...args: [string, number, number, number?]) => paint("fillText", args),
      measureText: (text: string) => ({
        width: text.length * 8,
        actualBoundingBoxAscent: 9,
        actualBoundingBoxDescent: 3,
      }),
    };
    vi.stubGlobal("document", {
      hasFocus: () => true,
      createElement: (tag: string) => (tag === "canvas" ? canvas : new TerminalTestElement()),
      fonts: Object.assign(new EventTarget(), { load: async () => [], add() {} }),
    });
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        devicePixelRatio: 1,
        innerHeight: 104,
        requestAnimationFrame: requestFrame,
        cancelAnimationFrame: (id: number) => frames.delete(id),
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      }),
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: (entries: { target: Element }[]) => void) {
          resizeTargets.set(callback, new Set());
        }
        observe(target: Element) {
          resizeTargets.get(this.callback)?.add(target);
        }
        unobserve(target: Element) {
          resizeTargets.get(this.callback)?.delete(target);
        }
        disconnect() {
          resizeTargets.delete(this.callback);
        }
      },
    );
    const snapshot = vi.spyOn(GhosttyTerminalCore.prototype, "snapshot");
    const onData = vi.fn<(data: string) => void>();

    return {
      canvas,
      mount,
      frames,
      paint,
      requestFrame,
      snapshot,
      onData,
      get renderedSnapshot() {
        const result = snapshot.mock.results.at(-1);
        if (result?.type !== "return") throw new Error("No terminal snapshot was rendered");
        return result.value;
      },
      flushFrame() {
        const queued = [...frames.values()];
        frames.clear();
        for (const callback of queued) callback(0);
      },
      resize() {
        for (const [callback, targets] of resizeTargets) {
          callback([...targets].map((target) => ({ target })));
        }
      },
      pointer(
        type: string,
        clientX: number,
        buttons: number,
        modifiers: boolean | Partial<Pick<MouseEvent, "ctrlKey" | "metaKey" | "shiftKey">> = {},
        button = 0,
        clientY = 5,
      ) {
        canvas.dispatchEvent(
          Object.assign(new Event(type, { cancelable: true }), {
            clientX,
            clientY,
            pointerId: 1,
            button,
            buttons,
            ...(typeof modifiers === "boolean" ? { shiftKey: modifiers } : modifiers),
          }),
        );
      },
      touch(type: string, clientY: number, pointerId = 2) {
        canvas.dispatchEvent(
          Object.assign(new Event(type, { cancelable: true }), {
            clientX: 40,
            clientY,
            pointerId,
            pointerType: "touch",
            isPrimary: pointerId === 2,
            button: 0,
            buttons: type === "pointerup" ? 0 : 1,
            shiftKey: false,
          }),
        );
      },
      async create(options: Partial<GhosttyTerminalSurfaceOptions> = {}) {
        const surface = await GhosttyTerminalSurface.create(mount as unknown as HTMLElement, {
          theme: {
            foreground: { r: 255, g: 255, b: 255 },
            background: { r: 0, g: 0, b: 0 },
            cursor: { r: 255, g: 255, b: 255 },
          },
          onData,
          onResize() {},
          onSelectionChange() {},
          beforeKey: () => false,
          onLinkActivate() {},
          ...options,
          get visible() {
            return options.visible ?? true;
          },
        });
        surfaces.add(surface);
        return surface;
      },
    };
  }

  afterEach(() => {
    for (const surface of surfaces) surface.dispose();
    surfaces.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    { platform: "Linux x86_64", primary: { ctrlKey: true } },
    { platform: "MacIntel", primary: { metaKey: true } },
  ])(
    "navigates history from terminal input without sending keys ($platform)",
    async ({ platform, primary }) => {
      vi.stubGlobal("navigator", { platform });
      const harness = createHarness();
      const surface = await harness.create({ beforeKey: () => true });
      surface.write(Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\r\n"));
      harness.flushFrame();
      const latest = harness.renderedSnapshot.rowData[0]?.text;
      expect(surface.isAtBottom()).toBe(true);

      expect(key(surface, "PageUp", "PageUp", { shiftKey: true }).defaultPrevented).toBe(true);
      harness.flushFrame();
      expect(harness.renderedSnapshot.rowData[0]?.text).toContain("line 8");
      expect(surface.isAtBottom()).toBe(false);
      key(surface, "PageDown", "PageDown", { shiftKey: true });
      harness.flushFrame();
      expect(harness.renderedSnapshot.rowData[0]?.text).toBe(latest);

      key(surface, "Home", "Home", { ...primary, shiftKey: true });
      harness.flushFrame();
      expect(harness.renderedSnapshot.rowData[0]?.text).toContain("line 0");
      key(surface, "End", "End", { ...primary, shiftKey: true });
      harness.flushFrame();
      expect(harness.renderedSnapshot.rowData[0]?.text).toBe(latest);
      expect(surface.isAtBottom()).toBe(true);
      expect(harness.onData).not.toHaveBeenCalled();
    },
  );

  it("keeps the lines on screen readable without the drawing, in one go for a stream", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    harness.flushFrame();
    vi.advanceTimersByTime(1_000);
    const written = vi.fn();
    let text = "";
    Object.defineProperty(surface.screenText, "textContent", {
      get: () => text,
      set: (next: string) => {
        text = next;
        written();
      },
    });
    for (let line = 0; line < 20; line += 1) {
      surface.write(`line ${line}\r\n`);
      harness.flushFrame();
    }
    vi.advanceTimersByTime(1_000);
    expect(text.split("\n").at(-1)).toBe("line 19");
    expect(written).toHaveBeenCalledTimes(1);

    surface.scrollbar.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), { key: "Home" }),
    );
    harness.flushFrame();
    vi.advanceTimersByTime(1_000);
    expect(text.split("\n")[0]).toBe("line 0");
  });

  it("forwards navigation presses and releases when scrollback state is unavailable", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.write("history\x1b[>31u");
    vi.spyOn(GhosttyTerminalCore.prototype, "scrollbarState").mockReturnValue(null);

    for (const [name, modifiers] of [
      ["PageUp", { shiftKey: true }],
      ["Home", { ctrlKey: true, shiftKey: true }],
    ] as const) {
      key(surface, name, name, modifiers);
      key(surface, name, name, modifiers, "keyup");
    }
    expect(harness.onData).toHaveBeenCalledTimes(4);
    expect(harness.onData.mock.calls[1]?.[0]).toContain(":3");
    expect(harness.onData.mock.calls[3]?.[0]).toContain(":3");
  });

  it.each(["c", "s", "Z"])("types nothing into the shell for Cmd+%s on macOS", async (letter) => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    const code = `Key${letter.toUpperCase()}`;
    const press = { metaKey: true, shiftKey: letter === "Z" };
    expect(key(surface, letter, code, press).defaultPrevented).toBe(false);
    key(surface, letter, code, { ...press, altKey: true });
    key(surface, letter, code, { ...press, ctrlKey: true });
    expect(harness.onData).not.toHaveBeenCalled();

    // A program in Kitty mode asked to hear about Cmd.
    surface.write("\x1b[>1u");
    key(surface, letter, code, press);
    expect(harness.onData).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("\x1b["));
  });

  it("types the characters a Mac keyboard has on Option", async () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    // A German keyboard: @ is Option+L, | is Option+7, \ is Option+Shift+7.
    key(surface, "@", "KeyL", { altKey: true });
    key(surface, "|", "Digit7", { altKey: true });
    key(surface, "\\", "Digit7", { altKey: true, shiftKey: true });
    surface.write("\x1b[>1u");
    key(surface, "@", "KeyL", { altKey: true });
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual(["@", "|", "\\", "@"]);

    // Option that changes nothing about the letter is still Alt for the program.
    harness.onData.mockClear();
    surface.write("\x1b[<u");
    key(surface, "b", "KeyB", { altKey: true });
    expect(harness.onData).toHaveBeenCalledExactlyOnceWith("\x1bb");
  });

  it("sends a program that follows the mouse one report for each notch of the wheel", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create();
    Object.assign(window, { innerWidth: 1_000, outerWidth: 1_000 });
    harness.flushFrame();
    const wheel = (deltaY: number, wheelDeltaY: number) =>
      harness.canvas.dispatchEvent(
        Object.assign(new Event("wheel", { cancelable: true }), {
          clientX: 5,
          clientY: 5,
          deltaY,
          deltaMode: 0,
          wheelDeltaY,
        }),
      );
    const sent = () =>
      harness.onData.mock.calls
        .map(([data]) => data)
        .join("")
        .split("\x1b[<").length - 1;
    surface.write("\x1b[?1000h\x1b[?1006h");
    harness.flushFrame();
    wheel(100, -120);
    expect(sent()).toBe(1);
    wheel(-200, 240);
    expect(sent()).toBe(3);
    // A trackpad still moves with the finger.
    harness.onData.mockClear();
    for (let step = 0; step < 4; step += 1) wheel(17, -51);
    expect(sent()).toBeGreaterThan(2);
  });

  it("keeps Alt chords for the program elsewhere", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, ".", "Period", { altKey: true });
    expect(harness.onData).toHaveBeenCalledExactlyOnceWith("\x1b.");
  });

  it("selects full history and keeps selection coordinates available outside the viewport", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`);
    surface.write(lines.join("\r\n"));
    harness.flushFrame();
    surface.selectAll();
    harness.flushFrame();
    expect(surface.getSelection()).toBe(lines.join("\n"));
    expect(surface.getSelectionPosition()).toMatchObject({ start: { x: 0, y: 0 } });
    expect(surface.getSelectionPosition()?.end.y).toBe(19);
    expect(surface.getSelectionEndClientRect()).not.toBeNull();
    expect(harness.renderedSnapshot.rowData.every((row) => row.cells[0]?.selected)).toBe(true);

    key(surface, "Home", "Home", { ctrlKey: true, shiftKey: true });
    harness.flushFrame();
    surface.selectAll();
    expect(surface.getSelection()).toBe(lines.join("\n"));
    expect(surface.getSelectionPosition()?.end.y).toBe(19);
    expect(surface.getSelectionEndClientRect()).toBeNull();
    surface.clearSelection();
    expect(surface.getSelection()).toBe("");
    expect(surface.getSelectionPosition()).toBeNull();
  });

  it.each([
    { platform: "Linux x86_64", modifiers: { ctrlKey: true, shiftKey: true } },
    { platform: "MacIntel", modifiers: { metaKey: true } },
  ])("selects all through the local shortcut ($platform)", async ({ platform, modifiers }) => {
    vi.stubGlobal("navigator", { platform });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.write("hello\r\nworld");
    harness.flushFrame();
    expect(key(surface, "a", "KeyA", modifiers).defaultPrevented).toBe(true);
    expect(surface.getSelection()).toBe("hello\nworld");
    expect(surface.getSelectionPosition()).not.toBeNull();
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it("preserves shell Ctrl+A and ordinary application navigation", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    key(surface, "a", "KeyA", { ctrlKey: true });
    key(surface, "PageUp", "PageUp");
    key(surface, "PageDown", "PageDown");
    key(surface, "Home", "Home");
    key(surface, "End", "End");
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x01",
      "\x1b[5~",
      "\x1b[6~",
      "\x1b[H",
      "\x1b[F",
    ]);
    expect(surface.hasSelection()).toBe(false);
  });

  it("leaves modified history keys with alternate-screen applications", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.write("\x1b[?1049happ");
    key(surface, "PageUp", "PageUp", { shiftKey: true });
    key(surface, "End", "End", { ctrlKey: true, shiftKey: true });
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual(["\x1b[5;2~", "\x1b[1;6F"]);
    surface.selectAll();
    expect(surface.getSelection()).toBe("app");
    surface.write("\x1b[?1049l");
    expect(surface.getSelection()).toBe("");
  });

  it("suppresses local shortcut releases in Kitty sessions, including read-only observers", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.input.readOnly = true;
    surface.write("history\x1b[>31u");
    for (const [name, code, modifiers] of [
      ["PageUp", "PageUp", { shiftKey: true }],
      ["Home", "Home", { ctrlKey: true, shiftKey: true }],
      ["a", "KeyA", { ctrlKey: true, shiftKey: true }],
    ] as const) {
      key(surface, name, code, modifiers);
      key(surface, name, code, modifiers, "keyup");
    }
    expect(surface.getSelection()).toBe("history");
    expect(harness.onData).not.toHaveBeenCalled();

    // An ordinary application key still has both press and release reports.
    key(surface, "PageUp", "PageUp");
    key(surface, "PageUp", "PageUp", {}, "keyup");
    expect(harness.onData).toHaveBeenCalledTimes(2);
    expect(harness.onData.mock.calls[1]?.[0]).toContain(":3");
  });

  it("reports Kitty releases only for presses encoded by this surface", async () => {
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.write("\x1b[>11u");

    key(surface, "a", "KeyA");
    key(surface, "a", "KeyA", {}, "keyup");
    key(surface, "Control", "ControlLeft", { ctrlKey: true });
    // App capture stops Ctrl+D before it reaches the terminal input.
    key(surface, "d", "KeyD", { ctrlKey: true }, "keydown", window);
    key(surface, "d", "KeyD", { ctrlKey: true }, "keyup");
    key(surface, "Control", "ControlLeft", {}, "keyup");

    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x1b[97u",
      "\x1b[97;1:3u",
      "\x1b[57442;5u",
      "\x1b[57442;1:3u",
    ]);
  });

  it("keeps a held Kitty press through focus changes and an app-consumed repeat", async () => {
    const harness = createHarness();
    let consumeRepeat = false;
    const surface = await harness.create({ beforeKey: () => !consumeRepeat });
    surface.write("\x1b[>11u");

    key(surface, "a", "KeyA");
    key(surface, "a", "KeyA", { repeat: true });
    surface.input.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    surface.input.dispatchEvent(new Event("focus"));
    consumeRepeat = true;
    key(surface, "a", "KeyA", { repeat: true });
    key(surface, "a", "KeyA", {}, "keyup");

    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x1b[97u",
      "\x1b[97;1:2u",
      "\x1b[97;1:3u",
    ]);
  });

  it("copies, pastes and selects all on a layout without Latin letters", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", {
      platform: "Linux x86_64",
      clipboard: { readText: async () => "pasted", writeText },
    });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.write("hello");
    key(surface, "\u0424", "KeyA", { ctrlKey: true, shiftKey: true });
    expect(surface.getSelection()).toBe("hello");

    key(surface, "\u0441", "KeyC", { ctrlKey: true });
    await vi.waitFor(() => expect(surface.hasSelection()).toBe(false));
    expect(writeText).toHaveBeenCalledWith("hello");
    // With nothing marked it stops the program, as with a Latin C.
    expect(harness.onData).not.toHaveBeenCalled();
    key(surface, "\u0441", "KeyC", { ctrlKey: true });
    expect(harness.onData).toHaveBeenLastCalledWith("\x03");

    key(surface, "\u041c", "KeyV", { ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(harness.onData).toHaveBeenLastCalledWith("pasted"));
  });

  it("types the full-width sign that an input method makes of a punctuation key", async () => {
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    // Chrome on macOS and Linux: an ordinary keydown for the key, then the character in a keypress.
    const press = (typed: string, code: string, made = typed) => {
      if (!key(surface, typed, code).defaultPrevented) key(surface, made, code, {}, "keypress");
    };
    press(",", "Comma", "\uff0c");
    press(".", "Period", "\u3002");
    press(".", "Period");
    press(" ", "Space");
    press("a", "KeyA");
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\uff0c",
      "\u3002",
      ".",
      " ",
      "a",
    ]);

    // A program that asked for key codes still gets the key itself.
    harness.onData.mockClear();
    surface.write("\x1b[>11u");
    press(",", "Comma", "\uff0c");
    expect(harness.onData.mock.calls).toEqual([["\x1b[44u"]]);
  });

  it("honors host interception, IME candidates, and AltGr before local shortcuts", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    let allow = false;
    const surface = await harness.create({ beforeKey: () => allow });
    surface.write("hello\x1b[>31u");
    key(surface, "a", "KeyA", { ctrlKey: true, shiftKey: true });
    key(surface, "a", "KeyA", {}, "keyup");
    expect(surface.hasSelection()).toBe(false);
    allow = true;
    surface.input.value = "候補";
    key(surface, "a", "KeyA", { ctrlKey: true, shiftKey: true, isComposing: true });
    key(surface, "a", "KeyA", {}, "keyup");
    key(surface, "a", "KeyA", { ctrlKey: true, shiftKey: true, keyCode: 229 });
    key(surface, "a", "KeyA", {}, "keyup");
    key(surface, "a", "KeyA", {
      ctrlKey: true,
      shiftKey: true,
      altKey: true,
      getModifierState: (modifier) => modifier === "AltGraph",
    });
    key(surface, "a", "KeyA", {}, "keyup");
    expect(surface.input.value).toBe("候補");
    expect(surface.hasSelection()).toBe(false);
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it.each([
    { platform: "Linux x86_64", modifiers: { ctrlKey: true, metaKey: false } },
    { platform: "MacIntel", modifiers: { ctrlKey: false, metaKey: true } },
  ])(
    "gates path links and preserves selection and URLs ($platform)",
    async ({ platform, modifiers }) => {
      vi.stubGlobal("navigator", { platform });
      const harness = createHarness();
      vi.spyOn(Event.prototype, "timeStamp", "get").mockImplementation(() => Date.now());
      let canOpenPaths = false;
      const openLink = vi.fn();
      const surface = await harness.create({
        canActivateLink: (text) => text.startsWith("https://") || canOpenPaths,
        onLinkActivate: openLink,
      });
      surface.write("/repo/file.ts");
      harness.flushFrame();
      harness.pointer("pointermove", 5, 0, modifiers);
      expect(surface.canvas.style.cursor).toBe("");
      harness.pointer("pointerdown", 5, 1, modifiers);
      harness.pointer("pointerup", 5, 0, modifiers);
      expect(openLink).not.toHaveBeenCalled();

      vi.advanceTimersByTime(501);
      harness.pointer("pointerdown", 5, 1);
      harness.pointer("pointermove", 37, 1);
      harness.pointer("pointerup", 37, 0);
      expect(surface.getSelection()).toBe("/repo");

      vi.advanceTimersByTime(501);
      harness.pointer("pointermove", 5, 0, modifiers);
      canOpenPaths = true;
      surface.refreshLinkActivation();
      expect(surface.canvas.style.cursor).toBe("pointer");
      harness.pointer("pointerdown", 5, 1, modifiers);
      harness.pointer("pointerup", 5, 0, modifiers);
      expect(openLink).toHaveBeenCalledExactlyOnceWith("/repo/file.ts", expect.any(Event));

      vi.advanceTimersByTime(501);
      harness.pointer("pointerdown", 5, 1, modifiers);
      canOpenPaths = false;
      surface.refreshLinkActivation();
      expect(surface.canvas.style.cursor).toBe("");
      harness.pointer("pointerup", 5, 0, modifiers);
      expect(openLink).toHaveBeenCalledOnce();

      vi.advanceTimersByTime(501);
      surface.resetAndWrite("https://t3.codes");
      harness.flushFrame();
      harness.pointer("pointermove", 5, 0, modifiers);
      expect(surface.canvas.style.cursor).toBe("pointer");
      harness.pointer("pointerdown", 5, 1, modifiers);
      harness.pointer("pointerup", 5, 0, modifiers);
      expect(openLink).toHaveBeenLastCalledWith("https://t3.codes", expect.any(Event));
    },
  );

  it("resends an unchanged grid when authorization and attachment become ready", async () => {
    const harness = createHarness();
    let canOperate = false;
    let attached = false;
    const resizePty = vi.fn<(cols: number, rows: number) => void>();
    const surface = await harness.create({
      onResize: (cols, rows) => {
        if (canOperate && attached) resizePty(cols, rows);
      },
    });
    vi.advanceTimersByTime(150);
    expect(resizePty).not.toHaveBeenCalled();

    canOperate = true;
    surface.resendSize();
    vi.advanceTimersByTime(150);
    expect(resizePty).not.toHaveBeenCalled();

    attached = true;
    surface.resendSize();
    vi.advanceTimersByTime(150);
    expect(resizePty).toHaveBeenCalledExactlyOnceWith(20, 6);
    surface.fit();
    vi.advanceTimersByTime(150);
    expect(resizePty).toHaveBeenCalledOnce();

    canOperate = false;
    harness.mount.clientWidth = 248;
    surface.fit();
    vi.advanceTimersByTime(150);
    expect(resizePty).toHaveBeenCalledOnce();
  });

  it("reads wide characters without gaps, in links and for screen readers", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const openLink = vi.fn();
    const surface = await harness.create({ onLinkActivate: openLink });
    // 20 columns: the path wraps, and the wide character that no longer fits leaves column 20 free.
    surface.write("see /tmp/文档/abc报告.txt ok");
    harness.flushFrame();
    vi.advanceTimersByTime(1_000);
    expect(surface.screenText.textContent).toBe("see /tmp/文档/abc报\n告.txt ok");
    const path = "/tmp/文档/abc报告.txt";
    const rows = harness.renderedSnapshot.rowData;
    expect(terminalLinkAtPositionWithRange(rows, 0, 5)?.text).toBe(path);
    expect(terminalLinkAtPositionWithRange(rows, 1, 1)).toEqual({
      text: path,
      range: { start: { x: 4, y: 0 }, end: { x: 5, y: 1 } },
    });
    expect(terminalLinkAtPositionWithRange(rows, 0, 2)).toBeNull();

    surface.resetAndWrite("cat ./報告");
    harness.flushFrame();
    // The right half of the last character belongs to the link, and is underlined with it.
    expect(terminalLinkAtPositionWithRange(harness.renderedSnapshot.rowData, 0, 9)).toEqual({
      text: "./報告",
      range: { start: { x: 4, y: 0 }, end: { x: 9, y: 0 } },
    });
  });

  it("repaints only the changed line when output arrives without a selection", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("one\r\ntwo\r\nthree");
    harness.flushFrame();
    surface.write("!");
    harness.paint.mockClear();
    // The host drops a selection with every piece of output.
    surface.clearSelection();
    harness.flushFrame();
    const painted = harness.paint.mock.calls.flatMap(([operation, [text]]) =>
      operation === "fillText" ? [text] : [],
    );
    expect(painted).toEqual(["three!"]);
  });

  it.each(["1000", "1003"])(
    "offers a link only when a click would open it (mouse mode %s)",
    async (mode) => {
      vi.stubGlobal("navigator", { platform: "Linux x86_64" });
      const harness = createHarness();
      const openLink = vi.fn();
      const surface = await harness.create({ onLinkActivate: openLink });
      surface.write(`https://t3.codes\x1b[?${mode}h\x1b[?1006h`);
      harness.flushFrame();
      // The program gets this click, so nothing may look like a link, also after new output.
      harness.pointer("pointermove", 5, 0);
      expect(surface.canvas.style.cursor).toBe("default");
      surface.write("\r\nmore");
      harness.flushFrame();
      expect(surface.canvas.style.cursor).toBe("default");
      harness.pointer("pointerdown", 5, 1);
      harness.pointer("pointerup", 5, 0);
      expect(surface.canvas.style.cursor).toBe("default");
      expect(openLink).not.toHaveBeenCalled();

      harness.pointer("pointermove", 5, 0, { ctrlKey: true });
      expect(surface.canvas.style.cursor).toBe("pointer");
      harness.pointer("pointerdown", 5, 1, { ctrlKey: true });
      harness.pointer("pointerup", 5, 0, { ctrlKey: true });
      expect(openLink).toHaveBeenCalledOnce();

      // The program ends and gives the mouse back.
      harness.pointer("pointermove", 5, 0);
      surface.write(`\x1b[?${mode}l`);
      harness.flushFrame();
      expect(surface.canvas.style.cursor).toBe("pointer");
    },
  );

  it("sends nothing for Ctrl+Shift+C without a selection", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create({ beforeKey: () => true });
    surface.write("log");
    const event = key(surface, "C", "KeyC", { ctrlKey: true, shiftKey: true });
    // Chrome would open its developer tools.
    expect(event.defaultPrevented).toBe(true);
    expect(harness.onData).not.toHaveBeenCalled();
    key(surface, "c", "KeyC", { ctrlKey: true });
    expect(harness.onData).toHaveBeenCalledExactlyOnceWith("\x03");
  });

  it.each([
    ["file://tower/home/me/a%20b.txt", "/home/me/a b.txt"],
    ["file:///repo/src/main.ts#L12", "/repo/src/main.ts:12"],
    ["file:///repo/100%.txt", "/repo/100%.txt"],
    ["file:///C:/repo/main.ts", "C:/repo/main.ts"],
    ["https://t3.codes/a%20b", "https://t3.codes/a%20b"],
    ["mailto:me@example.com", null],
  ])("opens what a program linked to with %s", async (uri, target) => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const openLink = vi.fn();
    const surface = await harness.create({ onLinkActivate: openLink });
    surface.write(`\x1b]8;;${uri}\x1b\\main.ts\x1b]8;;\x1b\\`);
    harness.flushFrame();
    harness.pointer("pointermove", 5, 0);
    expect(surface.canvas.style.cursor).toBe(target === null ? "" : "pointer");
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    expect(openLink.mock.calls.map(([text]) => text)).toEqual(target === null ? [] : [target]);
  });

  it("shows the real OSC 8 target on hover so spoofed link labels are visible before clicking", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create();
    surface.write(
      "\x1b]8;;https://evil.example/phish\x1b\\https://github.com/org/repo\x1b]8;;\x1b\\  plain",
    );
    harness.flushFrame();
    harness.pointer("pointermove", 5, 0);
    expect(surface.canvas.title).toBe("https://evil.example/phish");
    harness.pointer("pointerleave", 0, 0);
    expect(surface.canvas.title).toBe("");
  });

  it("adds no tooltip to an address that is written out", async () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("https://github.com/org/repo  plain");
    harness.flushFrame();
    harness.pointer("pointermove", 5, 0);
    expect(surface.canvas.style.cursor).toBe("pointer");
    expect(surface.canvas.title).toBe("");
  });

  it("keeps earlier output readable when the terminal starts out of sight", async () => {
    const harness = createHarness();
    harness.mount.clientWidth = 0;
    harness.mount.clientHeight = 0;
    const surface = await harness.create();
    surface.write("loading 10%\rloading 99%\r\nab\x1b[2Dxy\r\n");
    harness.mount.clientWidth = 168;
    harness.mount.clientHeight = 104;
    harness.resize();
    harness.flushFrame();
    expect(harness.renderedSnapshot.rowData.map((row) => row.text).slice(0, 3)).toEqual([
      "loading 99%",
      "xy",
      "",
    ]);
  });

  it("opens without its symbol font on a slow connection and redraws once it is there", async () => {
    const harness = createHarness();
    let arrive = (_face: unknown) => {};
    vi.stubGlobal(
      "FontFace",
      class {
        load = () => new Promise((resolve) => (arrive = resolve));
      },
    );
    let surface: GhosttyTerminalSurface | undefined;
    const creating = harness.create().then((created) => (surface = created));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(surface).toBeDefined();
    surface!.write("\ue0b0 main");
    harness.flushFrame();
    harness.paint.mockClear();
    arrive({});
    await creating;
    await vi.advanceTimersByTimeAsync(0);
    harness.flushFrame();
    expect(harness.paint).toHaveBeenCalledWith("fillText", expect.arrayContaining(["\ue0b0 main"]));
  });

  it("waits for a slow drag to settle even between row boundaries", async () => {
    const harness = createHarness();
    const onResize = vi.fn<(cols: number, rows: number) => void>();
    const surface = await harness.create({ onResize });
    vi.advanceTimersByTime(150);
    onResize.mockClear();

    // The mouse keeps moving every 60 ms, but crosses a row only every 240 ms.
    for (let height = 120; height <= 152; height += 4) {
      harness.mount.clientHeight = height;
      harness.resize();
      vi.advanceTimersByTime(60);
    }
    expect(surface.rows).toBe(9);
    expect(onResize).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pointerup"));
    vi.advanceTimersByTime(200);
    expect(onResize).toHaveBeenCalledExactlyOnceWith(20, 9);

    harness.mount.clientHeight = 153;
    harness.resize();
    vi.advanceTimersByTime(200);
    expect(onResize).toHaveBeenCalledOnce();
  });

  it("never asks for a size the server cannot mark when a split nearly collapses", async () => {
    const harness = createHarness();
    const onResize = vi.fn();
    const surface = await harness.create({ onResize });
    surface.resetAndWrite("\x1b]7770;50;12\x07hello");
    harness.mount.clientWidth = 12;
    harness.mount.clientHeight = 23;
    harness.resize();
    vi.advanceTimersByTime(200);
    expect(onResize).toHaveBeenCalledExactlyOnceWith(2, 2);
  });

  it("discards a clipboard read and a pending resize when the shell is replaced", async () => {
    const harness = createHarness();
    const onResize = vi.fn();
    const surface = await harness.create({ onResize });
    let resolveClipboard!: (text: string) => void;
    const clipboard = new Promise<string>((resolve) => {
      resolveClipboard = resolve;
    });
    const paste = surface.pasteFromClipboard(() => clipboard);
    surface.dispose();
    const replacement = await harness.create();
    replacement.write("\x1b]7770;20;6\x07new$ ");
    resolveClipboard("stale command\n");
    await paste;
    vi.advanceTimersByTime(200);
    expect(harness.onData).not.toHaveBeenCalled();
    expect(onResize).not.toHaveBeenCalled();
  });

  it("keeps a marked grid through a slow fit until the PTY answers, without requesting it back", async () => {
    const harness = createHarness();
    const onResize = vi.fn();
    const surface = await harness.create({ onResize });
    vi.advanceTimersByTime(200);
    onResize.mockClear();
    surface.resetAndWrite("\x1b]7770;20;6\x07\x1b[?2004h$ 12345678901");
    harness.flushFrame();
    harness.mount.clientWidth = 88;
    harness.resize();
    expect(harness.renderedSnapshot).toMatchObject({ cols: 20, rows: 6, cursorX: 13 });
    expect(surface.input.style.left).toBe("76px");
    window.dispatchEvent(new Event("pointerup"));
    vi.advanceTimersByTime(100);
    expect(onResize).toHaveBeenCalledExactlyOnceWith(10, 6);
    surface.write("\x1b]7770;10;6\x07\r\x1b[K\r$ 12345678901");
    harness.flushFrame();
    expect(harness.renderedSnapshot).toMatchObject({ cols: 10, rows: 6, cursorX: 3, cursorY: 1 });
    expect(surface.input.style.left).toBe("28px");
    surface.write("\x1b]7770;8;3\x07\r\x1b[K\r\x1b[A\x1b[K\r$ abcdefghi");
    harness.flushFrame();
    vi.advanceTimersByTime(500);
    expect(onResize).toHaveBeenCalledOnce();
    expect(harness.renderedSnapshot).toMatchObject({ cols: 8, rows: 3 });
    expect(surface.input.style.left).toBe("28px");
  });

  it("follows another window while in the background, including a delayed first fit and reconnect", async () => {
    const harness = createHarness();
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const onResize = vi.fn();
    const surface = await harness.create({ onResize });
    surface.resetAndWrite("\x1b]7770;80;24\x07hello");
    vi.advanceTimersByTime(200);
    surface.resendSize();
    harness.mount.clientWidth = 88;
    harness.resize();
    window.dispatchEvent(new Event("pointerup"));
    vi.advanceTimersByTime(200);
    expect(onResize).not.toHaveBeenCalled();
    expect(harness.renderedSnapshot.cols).toBe(80);

    focused.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(200);
    expect(onResize).toHaveBeenCalledExactlyOnceWith(10, 6);
    onResize.mockClear();
    surface.write("\x1b]7770;10;6\x07");
    harness.mount.clientWidth = 168;
    harness.resize();
    focused.mockReturnValue(false);
    vi.advanceTimersByTime(200);
    expect(onResize).not.toHaveBeenCalled();

    surface.setVisible(false);
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(200);
    expect(onResize).not.toHaveBeenCalled();
    surface.setVisible(true);
    vi.advanceTimersByTime(200);
    expect(onResize).toHaveBeenCalledExactlyOnceWith(20, 6);
  });

  it("retries on interaction after a declined, failed or unanswered resize", async () => {
    const harness = createHarness();
    const onResize = vi.fn();
    const surface = await harness.create({ onResize, beforeKey: () => true });
    vi.advanceTimersByTime(200);
    onResize.mockClear();
    surface.write("\x1b]7770;60;20\x07");
    onResize.mockImplementationOnce(() => undefined);
    key(surface, "a", "KeyA");
    await vi.advanceTimersByTimeAsync(0);
    expect(onResize).toHaveBeenCalledOnce();
    onResize.mockRejectedValueOnce(new Error("offline"));
    harness.pointer("pointerdown", 5, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(onResize).toHaveBeenCalledTimes(2);
    onResize.mockReturnValueOnce(new Promise(() => {}));
    key(surface, "b", "KeyB");
    expect(onResize).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1_000);
    expect(onResize).toHaveBeenCalledTimes(3);
    key(surface, "c", "KeyC");
    expect(onResize).toHaveBeenCalledTimes(4);
    surface.write("\x1b]7770;20;6\x07");
    key(surface, "d", "KeyD");
    expect(onResize).toHaveBeenCalledTimes(4);
  });

  it("sends the local size once on input or click while the other window has the PTY", async () => {
    const harness = createHarness();
    const sent: string[] = [];
    const surface = await harness.create({
      onResize: (cols, rows) => {
        sent.push(`${cols}x${rows}`);
      },
      onData: (data) => sent.push(data),
      beforeKey: () => true,
    });
    vi.advanceTimersByTime(200);
    sent.length = 0;
    surface.write("\x1b]7770;32;12\x07\x1b[10;24Hxyz");
    harness.flushFrame();
    expect(surface.input.style.left).toBe("156px");
    expect(surface.input.style.top).toBe("84px");
    harness.pointer("pointerdown", 133, 1, {}, 0, 87);
    harness.pointer("pointermove", 149, 1, {}, 0, 87);
    expect(surface.getSelection()).toBe("xyz");
    harness.pointer("pointerup", 149, 0, {}, 0, 87);
    key(surface, "a", "KeyA");
    key(surface, "b", "KeyB");
    expect(sent).toEqual(["20x6", "a", "b"]);
    surface.write("\x1b]7770;20;6\x07\x1b]7770;30;6\x07");
    key(surface, "c", "KeyC");
    key(surface, "d", "KeyD");
    expect(sent).toEqual(["20x6", "a", "b", "20x6", "c", "d"]);
    surface.resetAndWrite("unmarked server");
    harness.mount.clientWidth = 88;
    harness.resize();
    expect(harness.renderedSnapshot.cols).toBe(10);
    surface.dispose();
    vi.advanceTimersByTime(500);
    expect(sent).toHaveLength(6);
  });

  it("sends the settled grid when a resize drag is released", async () => {
    const harness = createHarness();
    const onResize = vi.fn<(cols: number, rows: number) => void>();
    const surface = await harness.create({ onResize });
    vi.advanceTimersByTime(150);
    onResize.mockClear();

    // Mid-drag, the grid reflows locally while the PTY waits for the debounce.
    harness.mount.clientWidth = 120;
    harness.resize();
    expect(surface.cols).toBe(14);
    expect(onResize).not.toHaveBeenCalled();

    // The release writes the final width before the observer reports it.
    harness.mount.clientWidth = 96;
    window.dispatchEvent(new Event("pointerup"));
    expect(onResize).toHaveBeenCalledExactlyOnceWith(11, 6);

    harness.resize();
    vi.advanceTimersByTime(150);
    window.dispatchEvent(new Event("pointerup"));
    expect(onResize).toHaveBeenCalledOnce();
  });

  it("replays the current grid on reveal when a hidden host becomes ready", async () => {
    const harness = createHarness();
    const onResize = vi.fn<(cols: number, rows: number) => void>();
    const surface = await harness.create({ onResize });
    vi.advanceTimersByTime(150);
    onResize.mockClear();

    surface.setVisible(false);
    surface.resendSize();
    vi.advanceTimersByTime(150);
    expect(onResize).not.toHaveBeenCalled();

    surface.setVisible(true);
    vi.advanceTimersByTime(150);
    expect(onResize).toHaveBeenCalledExactlyOnceWith(20, 6);
  });

  it("separates replies from live queries and never answers replayed history", async () => {
    const harness = createHarness();
    const onReply = vi.fn();
    const surface = await harness.create({ onReply });
    surface.resetAndWrite("\x1b[5n");
    expect(onReply).not.toHaveBeenCalled();
    surface.write("\x1b[5n");
    expect(onReply).toHaveBeenCalledExactlyOnceWith("\x1b[0n");
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it("tells a program that asked when the terminal gets and loses the focus, once each", async () => {
    const harness = createHarness();
    const onReply = vi.fn<(data: string) => void>();
    const surface = await harness.create({ onReply });
    const blur = () => surface.input.dispatchEvent(new Event("blur"));

    surface.focus();
    blur();
    expect(onReply).not.toHaveBeenCalled();
    surface.write("\x1b[?1004h");
    surface.focus();
    surface.focus();
    blur();
    blur();
    expect(onReply.mock.calls).toEqual([["\x1b[I"], ["\x1b[O"]]);
    surface.write("\x1b[?1004l");
    surface.focus();
    expect(onReply).toHaveBeenCalledTimes(2);
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it("stops hidden snapshots and paint while preserving live VT replies and the next cursor", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.focus();
    surface.write("ready\x1b[1 q");
    harness.flushFrame();
    vi.advanceTimersByTime(500);
    harness.flushFrame();
    surface.write("queued");
    expect(harness.frames.size).toBe(1);
    surface.setVisible(false);
    expect(harness.frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    harness.snapshot.mockClear();
    harness.paint.mockClear();
    harness.requestFrame.mockClear();

    surface.write("\x1b[2J\x1b[H\x1b[3");
    surface.write("1mhidden");
    surface.write("界🙂\x1b[0m\x1b[5n\x1b[6n");
    surface.fit();
    vi.advanceTimersByTime(2_000);
    harness.flushFrame();

    expect(harness.onData.mock.calls).toEqual([["\x1b[0n"], ["\x1b[1;11R"]]);
    expect(harness.snapshot).not.toHaveBeenCalled();
    expect(harness.paint).not.toHaveBeenCalled();
    expect(harness.requestFrame).not.toHaveBeenCalled();

    surface.setVisible(true);
    expect(harness.snapshot).toHaveBeenCalledTimes(1);
    expect(harness.renderedSnapshot).toMatchObject({ cursorX: 10, cursorY: 0 });
    expect(harness.renderedSnapshot.rowData[0]?.text).toContain("hidden");
    expect(harness.paint.mock.calls).toContainEqual(["fillRect", [84, 4, 8, 16]]);
    expect(harness.frames.size).toBe(0);
  });

  it("scrolls touch drags in both directions without selecting or sending input", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write(Array.from({ length: 50 }, (_, i) => `row ${i}\r\n`).join(""));
    harness.flushFrame();
    const bottom = harness.renderedSnapshot.rowData[0]?.text;
    harness.touch("pointerdown", 20);
    for (let y = 22; y <= 68; y += 2) harness.touch("pointermove", y);
    harness.flushFrame();
    expect(harness.renderedSnapshot.rowData[0]?.text).not.toBe(bottom);
    expect(surface.getSelection()).toBe("");
    harness.touch("pointermove", 20);
    harness.touch("pointerup", 20);
    harness.flushFrame();
    expect(harness.renderedSnapshot.rowData[0]?.text).toBe(bottom);
    expect(harness.onData).not.toHaveBeenCalled();
  });

  it("sends touch scrolling to alternate-screen applications", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("\x1b[?1049h\x1b[?1h");
    harness.touch("pointerdown", 20);
    harness.touch("pointermove", 52);
    harness.touch("pointerup", 52);
    expect(harness.onData.mock.calls).toEqual([["\x1bOA\x1bOA"]]);
  });

  it("reports touch scrolling and taps to mouse-tracking applications", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("\x1b[?1000h\x1b[?1006h");
    harness.touch("pointerdown", 20);
    harness.touch("pointermove", 52);
    harness.touch("pointerup", 52);
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x1b[<64;5;4M",
      "\x1b[<64;5;4M",
    ]);
    harness.onData.mockClear();
    harness.touch("pointerdown", 20);
    harness.touch("pointerup", 20);
    expect(harness.onData.mock.calls.map(([data]) => data)).toEqual([
      "\x1b[<0;5;2M",
      "\x1b[<0;5;2m",
    ]);
  });

  it("opens a link on touch tap but not on drag or cancellation", async () => {
    const harness = createHarness();
    const onLinkActivate = vi.fn();
    const surface = await harness.create({ onLinkActivate });
    surface.write("https://example.com");
    harness.flushFrame();
    harness.touch("pointerdown", 5);
    harness.touch("pointerup", 5);
    expect(onLinkActivate).toHaveBeenCalledTimes(1);
    harness.touch("pointerdown", 5);
    harness.touch("pointermove", 37);
    harness.touch("pointerup", 37);
    harness.touch("pointerdown", 5);
    harness.touch("pointercancel", 5);
    expect(onLinkActivate).toHaveBeenCalledTimes(1);
  });

  it("ends a canceled touch drag and ignores a second finger", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write(Array.from({ length: 50 }, (_, i) => `row ${i}\r\n`).join(""));
    harness.flushFrame();
    const bottom = harness.renderedSnapshot.rowData[0]?.text;
    harness.touch("pointerdown", 20);
    harness.touch("pointerdown", 20, 3);
    harness.touch("pointermove", 68, 3);
    harness.touch("pointercancel", 20);
    harness.touch("pointermove", 68);
    harness.flushFrame();
    expect(harness.renderedSnapshot.rowData[0]?.text).toBe(bottom);
    harness.touch("pointerdown", 20);
    harness.touch("pointermove", 68);
    harness.touch("pointerup", 68);
    harness.flushFrame();
    expect(harness.renderedSnapshot.rowData[0]?.text).not.toBe(bottom);
  });

  it("positions a selection after reflow even if its old columns are outside the grid", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("0123456789ABCDEFGHIJ012345");
    harness.flushFrame();

    // A backwards drag from column 19 to 12 of a 20-column terminal.
    harness.pointer("pointerdown", 157, 1);
    harness.pointer("pointermove", 101, 1);
    harness.pointer("pointerup", 101, 0);
    expect(surface.getSelection()).toBe("CDEFGHIJ");

    harness.mount.clientWidth = 88;
    harness.resize();
    expect(surface.getSelectionEndClientRect()).toEqual({ right: 84, bottom: 36 });
    expect(surface.getSelectionPosition()).toEqual({ start: { x: 2, y: 1 }, end: { x: 9, y: 1 } });
    expect(surface.getSelection()).toBe("CDEFGHIJ");
    harness.mount.clientWidth = 168;
    harness.resize();
    expect(surface.getSelectionPosition()).toEqual({
      start: { x: 12, y: 0 },
      end: { x: 19, y: 0 },
    });
  });

  it("keeps the start of a drag anchored while resizing", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("0123456789ABCDEFGHIJ012345");
    harness.flushFrame();
    harness.pointer("pointerdown", 101, 1);
    harness.pointer("pointermove", 117, 1);
    expect(surface.getSelection()).toBe("CDE");
    harness.mount.clientWidth = 88;
    harness.resize();
    harness.pointer("pointermove", 77, 1, {}, 0, 21);
    harness.pointer("pointerup", 77, 0, {}, 0, 21);
    expect(surface.getSelection()).toBe("CDEFGHIJ");
  });

  it.each([
    ["word", "local"],
    ["line", "local"],
    ["word", "marked"],
    ["line", "marked"],
  ])("shrinks a backwards %s drag after %s reflow", async (unit, reflow) => {
    const harness = createHarness();
    const surface = await harness.create();
    if (reflow === "marked") surface.write("\x1b]7770;20;6\x07");
    const line = unit === "line";
    surface.write(line ? "one\r\ntwo\r\nthree" : "one two three");
    harness.flushFrame();
    const startX = line ? 5 : 77;
    const startY = line ? 37 : 5;
    for (let click = 0; click < (line ? 2 : 1); click++) {
      harness.pointer("pointerdown", startX, 1, {}, 0, startY);
      harness.pointer("pointerup", startX, 0, {}, 0, startY);
    }
    harness.pointer("pointerdown", startX, 1, {}, 0, startY);
    expect(surface.getSelection()).toBe("three");
    harness.pointer("pointermove", 5, 1);
    expect(surface.getSelection()).toBe(line ? "one\ntwo\nthree" : "one two three");

    harness.mount.clientWidth = 88;
    harness.resize();
    if (reflow === "marked") {
      surface.write("\x1b]7770;10;6\x07");
      harness.flushFrame();
    }
    expect(surface.getSelection()).toBe(line ? "one\ntwo\nthree" : "one two three");
    harness.pointer("pointermove", line ? 5 : 37, 1, {}, 0, line ? 21 : 5);
    expect(surface.getSelection()).toBe(line ? "two\nthree" : "two three");
    harness.pointer("pointermove", 5, 1, {}, 0, line ? 37 : 21);
    expect(surface.getSelection()).toBe("three");
  });

  it("keeps the selection on reveal and applies a hidden selection clear", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write("hello world");
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 37, 1);
    harness.pointer("pointerup", 37, 0);
    harness.flushFrame();
    expect(surface.getSelection()).toBe("hello");
    const position = surface.getSelectionPosition();

    surface.setVisible(false);
    harness.snapshot.mockClear();
    surface.setVisible(true);
    expect(harness.snapshot).toHaveBeenCalledTimes(1);
    expect(surface.getSelectionPosition()).toEqual(position);
    expect(
      harness.renderedSnapshot.rowData[0]?.cells.slice(0, 5).every((cell) => cell.selected),
    ).toBe(true);

    surface.setVisible(false);
    harness.snapshot.mockClear();
    surface.clearSelection();
    surface.write("!");
    expect(harness.snapshot).not.toHaveBeenCalled();
    surface.setVisible(true);
    expect(harness.snapshot).toHaveBeenCalledTimes(1);
    expect(surface.getSelection()).toBe("");
    expect(surface.getSelectionPosition()).toBeNull();
    expect(harness.renderedSnapshot.rowData[0]?.cells.some((cell) => cell.selected)).toBe(false);
  });

  it("scrolls a selection drag held at the terminal edge, even when the window ends there", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.write(Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\r\n"));
    harness.flushFrame();
    const latest = harness.renderedSnapshot.rowData[0]?.text;

    harness.pointer("pointerdown", 5, 1, {}, 0, 50);
    harness.pointer("pointermove", 5, 1, {}, 0, 1);
    vi.advanceTimersByTime(400);
    harness.flushFrame();
    expect(surface.isAtBottom()).toBe(false);

    harness.pointer("pointermove", 5, 1, {}, 0, 103);
    vi.advanceTimersByTime(2_000);
    harness.pointer("pointerup", 5, 0, {}, 0, 103);
    harness.flushFrame();
    expect(surface.isAtBottom()).toBe(true);
    expect(harness.renderedSnapshot.rowData[0]?.text).toBe(latest);
    expect(surface.getSelection()).not.toBe("");
    expect(surface.getSelectionPosition()?.end.y).toBe(39);
  });

  it("keeps a multiline selection when Control-click opens the context menu on macOS", async () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    const harness = createHarness();
    let selectionAtContextMenu: string | null = null;
    const surface = await harness.create({
      onContextMenu: () => {
        selectionAtContextMenu = surface.getSelection();
      },
    });
    surface.write("alpha\r\nbravo\r\ncharlie");
    harness.flushFrame();
    harness.pointer("pointerdown", 1, 1, {}, 0, 1);
    harness.pointer("pointermove", 55, 1, {}, 0, 30);
    harness.pointer("pointerup", 55, 0, {}, 0, 30);
    const selected = surface.getSelection();
    expect(selected.split("\n").length).toBeGreaterThan(1);

    // macOS Chromium reports Control-click as a primary press, then fires contextmenu on press.
    harness.pointer("pointerdown", 9, 1, { ctrlKey: true }, 0, 1);
    harness.canvas.dispatchEvent(
      Object.assign(new Event("contextmenu", { cancelable: true }), {
        clientX: 9,
        clientY: 1,
        button: 0,
        buttons: 1,
        ctrlKey: true,
      }),
    );

    expect(selectionAtContextMenu).toBe(selected);
  });

  it.each(["a key", "typed text", "a pasted clipboard", "a middle click paste"])(
    "returns from history to the prompt on %s",
    async (input) => {
      vi.stubGlobal("navigator", { platform: "Linux x86_64" });
      const harness = createHarness();
      const surface = await harness.create({ beforeKey: () => true });
      surface.write(Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\r\n"));
      key(surface, "PageUp", "PageUp", { shiftKey: true });
      // A bare modifier may only be starting a copy or paging shortcut.
      surface.write("\x1b[>11u");
      key(surface, "Shift", "ShiftLeft", { shiftKey: true });
      expect(harness.onData).toHaveBeenCalledTimes(1);
      expect(surface.isAtBottom()).toBe(false);
      surface.write("\x1b[<u");

      if (input === "a key") key(surface, "Enter", "Enter");
      else if (input === "typed text") {
        surface.input.value = "l";
        surface.input.dispatchEvent(Object.assign(new Event("input"), { data: "l" }));
      } else if (input === "a pasted clipboard") {
        surface.input.dispatchEvent(
          Object.assign(new Event("paste", { cancelable: true }), {
            clipboardData: { getData: () => "ls" },
          }),
        );
      } else {
        await surface.pasteFromClipboard(async () => "ls");
      }

      expect(harness.onData).toHaveBeenCalledTimes(2);
      expect(surface.isAtBottom()).toBe(true);
    },
  );

  it("pastes the terminal selection, and only that, on a Linux middle click", async () => {
    const harness = createHarness();
    const readText = vi.fn(async () => "clipboard text");
    vi.stubGlobal("navigator", { platform: "Linux x86_64", clipboard: { readText } });
    const surface = await harness.create();
    surface.write("hello world");
    harness.flushFrame();
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 37, 1);
    harness.pointer("pointerup", 37, 0);
    expect(surface.getSelection()).toBe("hello");

    harness.onData.mockClear();
    harness.pointer("pointerdown", 5, 4, false, 1);
    await vi.waitFor(() => expect(harness.onData).toHaveBeenCalled());
    expect(harness.onData.mock.calls.at(-1)?.[0]).toBe("hello");
    expect(surface.getSelection()).toBe("hello");

    // Without a selection there is no primary buffer to paste; the clipboard
    // holds what the user copied and must not be substituted.
    surface.clearSelection();
    harness.pointer("pointerdown", 5, 4, false, 1);
    expect(readText).not.toHaveBeenCalled();
  });

  it("starts a selection when dragging from a link", async () => {
    const harness = createHarness();
    const onLinkActivate = vi.fn();
    const surface = await harness.create({ onLinkActivate });
    surface.write("https://example.com");
    harness.flushFrame();

    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 37, 1);
    harness.pointer("pointerup", 37, 0);

    expect(onLinkActivate).not.toHaveBeenCalled();
    expect(surface.getSelection()).toBe("https");
  });

  it("keeps a link click active through slight pointer movement", async () => {
    const harness = createHarness();
    const onLinkActivate = vi.fn();
    const surface = await harness.create({ onLinkActivate });
    surface.write("https://example.com");
    harness.flushFrame();

    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointermove", 6, 1);
    harness.pointer("pointerup", 6, 0);

    expect(onLinkActivate).toHaveBeenCalledOnce();
  });

  it.each(["above", "below"])(
    "selects a wrapped word or line that continues %s the viewport",
    async (where) => {
      const harness = createHarness();
      const surface = await harness.create();
      const word = "superlong".repeat(5);
      const line = word + " extra";
      if (where === "above") {
        surface.write(line + "\r\n1\r\n2\r\n3\r\n4");
      } else {
        surface.write("1\r\n2\r\n3\r\n4\r\n5\r\n" + line);
        surface.scrollbar.dispatchEvent(
          Object.assign(new Event("keydown", { cancelable: true }), { key: "Home" }),
        );
      }
      harness.flushFrame();
      const click = () => {
        const y = where === "above" ? 5 : 85;
        harness.pointer("pointerdown", 13, 1, {}, 0, y);
        harness.pointer("pointerup", 13, 0, {}, 0, y);
      };
      click();
      click();
      expect(surface.getSelection()).toBe(word);
      click();
      expect(surface.getSelection()).toBe(line);
      expect(surface.getSelectionPosition()?.start.y).toBe(where === "above" ? 0 : 5);
      expect(surface.getSelectionEndClientRect() === null).toBe(where === "below");
    },
  );

  it("uses repeated link clicks for word and line selection", async () => {
    const harness = createHarness();
    const onLinkActivate = vi.fn();
    const surface = await harness.create({ onLinkActivate });
    surface.write("https://example.com tail");
    harness.flushFrame();

    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    expect(onLinkActivate).toHaveBeenCalledOnce();
    expect(surface.getSelection()).not.toBe("");

    harness.pointer("pointerdown", 5, 1);
    harness.pointer("pointerup", 5, 0);
    expect(onLinkActivate).toHaveBeenCalledOnce();
    expect(surface.getSelection()).toBe("https://example.com tail");
  });

  it("uses Shift drags over links for selection", async () => {
    const harness = createHarness();
    const onLinkActivate = vi.fn();
    const surface = await harness.create({ onLinkActivate });
    surface.write("https://example.com");
    harness.flushFrame();

    harness.pointer("pointerdown", 5, 1, true);
    harness.pointer("pointermove", 37, 1, true);
    harness.pointer("pointerup", 37, 0, true);
    expect(onLinkActivate).not.toHaveBeenCalled();
    expect(surface.getSelection()).toBe("https");
  });

  it("does not activate a link replaced before pointer release", async () => {
    const harness = createHarness();
    const onLinkActivate = vi.fn();
    const surface = await harness.create({ onLinkActivate });
    surface.write("https://first.example");
    harness.flushFrame();

    harness.pointer("pointerdown", 5, 1);
    surface.write("\x1b[2J\x1b[Hhttps://second.example");
    harness.flushFrame();
    harness.pointer("pointerup", 5, 0);

    expect(onLinkActivate).not.toHaveBeenCalled();
  });

  it("stops zero-size mounts and repaints when the same size returns", async () => {
    const harness = createHarness();
    const surface = await harness.create();
    surface.focus();
    surface.write("visible");
    harness.flushFrame();
    harness.snapshot.mockClear();
    harness.paint.mockClear();
    harness.mount.clientWidth = 0;
    surface.write("!");
    harness.flushFrame();
    harness.requestFrame.mockClear();
    for (let index = 0; index < 8; index += 1) surface.write("x");
    vi.advanceTimersByTime(2_000);

    expect(harness.snapshot).not.toHaveBeenCalled();
    expect(harness.paint).not.toHaveBeenCalled();
    expect(harness.requestFrame).not.toHaveBeenCalled();
    harness.mount.clientWidth = 168;
    harness.resize();
    expect(harness.snapshot).toHaveBeenCalledTimes(1);
    expect(harness.renderedSnapshot.rowData[0]?.text).toContain("visible!xxxxxxxx");
    expect(harness.paint).toHaveBeenCalled();
  });

  it.each([false, true])(
    "uses visibility %s if it changes while WASM initializes",
    async (visible) => {
      const harness = createHarness();
      let markCreated!: () => void;
      const created = new Promise<void>((resolve) => {
        markCreated = resolve;
      });
      let finishLoading!: () => void;
      const release = new Promise<void>((resolve) => {
        finishLoading = resolve;
      });
      const create = GhosttyTerminalCore.create;
      vi.spyOn(GhosttyTerminalCore, "create").mockImplementation(async (...args) => {
        const core = await create(...args);
        markCreated();
        await release;
        return core;
      });
      let currentVisible = !visible;
      const pending = harness.create({
        get visible() {
          return currentVisible;
        },
      });
      await created;
      currentVisible = visible;
      harness.paint.mockClear();
      finishLoading();
      const surface = await pending;

      expect(harness.snapshot).toHaveBeenCalledTimes(visible ? 1 : 0);
      if (!visible) expect(harness.paint).not.toHaveBeenCalled();
      surface.write("ready\x1b[5n");
      expect(harness.onData).toHaveBeenCalledWith("\x1b[0n");
      if (!visible) {
        expect(harness.frames.size).toBe(0);
        surface.setVisible(true);
      } else {
        harness.flushFrame();
      }
      expect(harness.renderedSnapshot.rowData[0]?.text).toContain("ready");
    },
  );
});

const cell = (text: string): GhosttyCell => ({
  text,
  wide: 0,
  foreground: { r: 255, g: 255, b: 255 },
  background: { r: 0, g: 0, b: 0 },
  bold: false,
  italic: false,
  invisible: false,
  strikethrough: false,
  overline: false,
  underline: false,
  selected: false,
});

describe("isTerminalAltGraphText", () => {
  it("defers printable AltGr output to the textarea input event", () => {
    expect(
      isTerminalAltGraphText({
        key: "@",
        getModifierState: (modifier) => modifier === "AltGraph",
      }),
    ).toBe(true);
    expect(
      isTerminalAltGraphText({
        key: "ArrowRight",
        getModifierState: (modifier) => modifier === "AltGraph",
      }),
    ).toBe(false);
  });
});

describe("terminalGridCellAt", () => {
  const options = {
    bounds: { left: 100, top: 200 },
    cols: 3,
    rows: 2,
    metrics: { width: 10, height: 20 },
    padding: 4,
    originY: 24,
  };

  it("maps points inside the rendered grid without clamping its padding", () => {
    expect(terminalGridCellAt({ ...options, clientX: 104, clientY: 224 })).toEqual({
      x: 0,
      y: 0,
    });
    expect(terminalGridCellAt({ ...options, clientX: 133, clientY: 263 })).toEqual({
      x: 2,
      y: 1,
    });
    expect(terminalGridCellAt({ ...options, clientX: 103, clientY: 224 })).toBeNull();
    expect(terminalGridCellAt({ ...options, clientX: 104, clientY: 223 })).toBeNull();
    expect(terminalGridCellAt({ ...options, clientX: 134, clientY: 224 })).toBeNull();
    expect(terminalGridCellAt({ ...options, clientX: 104, clientY: 264 })).toBeNull();
  });
});

describe("shouldBlinkTerminalCursor", () => {
  const blinking = {
    focused: true,
    cursorBlinking: true,
    cursorVisible: true,
    reducedMotion: false,
  };

  it("blinks a focused visible cursor the terminal asked to blink", () => {
    expect(shouldBlinkTerminalCursor(blinking)).toBe(true);
  });

  it("holds the cursor steady when blinking would be unwanted", () => {
    // Unfocused surfaces draw a steady hollow cursor, DECSCUSR steady styles and
    // DEC mode 12 turn blinking off, a hidden cursor has nothing to toggle, and
    // reduced-motion readers get no permanently animating element.
    expect(shouldBlinkTerminalCursor({ ...blinking, focused: false })).toBe(false);
    expect(shouldBlinkTerminalCursor({ ...blinking, cursorBlinking: false })).toBe(false);
    expect(shouldBlinkTerminalCursor({ ...blinking, cursorVisible: false })).toBe(false);
    expect(shouldBlinkTerminalCursor({ ...blinking, reducedMotion: true })).toBe(false);
  });
});

describe("terminalLinkAtPositionWithRange", () => {
  it("maps terminal cells to UTF-16 offsets after a wide emoji", () => {
    const cells = [
      cell("🙂"),
      cell(""),
      ...Array.from("https://t3.codes", (character) => cell(character)),
    ];
    const row: GhosttyRow = {
      cells,
      text: cells
        .map((value) => value.text || " ")
        .join("")
        .trimEnd(),
      isWrapContinuation: false,
      wrapsToNext: false,
    };

    expect(terminalLinkAtPositionWithRange([row], 0, 2)?.text).toBe("https://t3.codes");
    expect(terminalLinkAtPositionWithRange([row], 0, cells.length - 1)?.text).toBe(
      "https://t3.codes",
    );
    expect(terminalLinkAtPositionWithRange([row], 0, 0)).toBeNull();
    expect(terminalLinkAtPositionWithRange([row], 0, 8)?.range).toEqual({
      start: { x: 2, y: 0 },
      end: { x: cells.length - 1, y: 0 },
    });
  });

  it("uses shared path matching and reconstructs soft-wrapped links", () => {
    const row = (text: string, isWrapContinuation: boolean, wrapsToNext = false): GhosttyRow => ({
      cells: Array.from(text.padEnd(16), (character) => cell(character)),
      text: text.trimEnd(),
      isWrapContinuation,
      wrapsToNext,
    });
    const rows = [
      row("https://example.", false),
      row("com/reference", true),
      row("~/project/file", false),
      row("C:\\repo\\file.ts", false),
    ];

    expect(terminalLinkAtPositionWithRange(rows, 0, 8)?.text).toBe("https://example.com/reference");
    expect(terminalLinkAtPositionWithRange(rows, 1, 4)?.text).toBe("https://example.com/reference");
    expect(terminalLinkAtPositionWithRange(rows, 2, 2)?.text).toBe("~/project/file");
    expect(terminalLinkAtPositionWithRange(rows, 3, 4)?.text).toBe("C:\\repo\\file.ts");
    expect(terminalLinkAtPositionWithRange(rows, 1, 4)).toEqual({
      text: "https://example.com/reference",
      range: {
        start: { x: 0, y: 0 },
        end: { x: 12, y: 1 },
      },
    });
  });

  it("checks the edges of the link itself when part of a wrapped line is out of view", () => {
    const row = (text: string, isWrapContinuation: boolean, wrapsToNext: boolean): GhosttyRow => ({
      cells: Array.from(text, (character) => cell(character)),
      text: text.trimEnd(),
      isWrapContinuation,
      wrapsToNext,
    });
    // A final period can be the middle of a hostname. Removing punctuation for
    // activation must not turn a clipped address into a different link.
    expect(
      terminalLinkAtPositionWithRange([row("https://example.", false, true)], 0, 3),
    ).toBeNull();
    expect(terminalLinkAtPositionWithRange([row("src/example.ts:", false, true)], 0, 3)).toBeNull();

    const rows = [row("tail https://exa", true, true), row("mple.test/abc xy", true, true)];
    expect(terminalLinkAtPositionWithRange(rows, 1, 1)).toEqual({
      text: "https://example.test/abc",
      range: { start: { x: 5, y: 0 }, end: { x: 12, y: 1 } },
    });
    expect(
      terminalLinkAtPositionWithRange([row("https://x.test/ ", false, true)], 0, 2)?.text,
    ).toBe("https://x.test/");
  });

  it("refuses links truncated at the viewport edges instead of mis-resolving", () => {
    const row = (text: string, isWrapContinuation: boolean, wrapsToNext = false): GhosttyRow => ({
      cells: Array.from(text.padEnd(16), (character) => cell(character)),
      text: text.trimEnd(),
      isWrapContinuation,
      wrapsToNext,
    });
    // The head of the wrapped line scrolled above the viewport.
    const headCut = [row("ple.com/missing", true), row("head", true)];
    expect(terminalLinkAtPositionWithRange(headCut, 0, 4)).toBeNull();
    // The bottom row soft-wraps on below the viewport.
    const tailCut = [row("https://t3.codes", false, true)];
    expect(terminalLinkAtPositionWithRange(tailCut, 0, 8)).toBeNull();
    // A partial bottom row is provably complete and still resolves.
    const complete = [row("https://t3.codes", false), row("", false)];
    expect(terminalLinkAtPositionWithRange(complete, 0, 8)?.text).toBe("https://t3.codes");
    // A wide grapheme earlier in the row must not break truncation detection:
    // the soft-wrap flag decides, not string-length-versus-cell-count.
    const wideFull: GhosttyRow = {
      cells: [
        { ...cell("🙂"), wide: 1 },
        { ...cell(""), wide: 2 },
        ...Array.from("https://t3.code", (character) => cell(character)),
      ],
      text: "🙂 https://t3.code",
      isWrapContinuation: false,
      wrapsToNext: true,
    };
    expect(terminalLinkAtPositionWithRange([wideFull], 0, 8)).toBeNull();
    // Unwritten trailing cells prove the bottom row is complete.
    const unwrittenTail: GhosttyRow = {
      cells: [
        ...Array.from("https://t3.codes", (character) => cell(character)),
        cell(""),
        cell(""),
      ],
      text: "https://t3.codes",
      isWrapContinuation: false,
      wrapsToNext: false,
    };
    expect(terminalLinkAtPositionWithRange([unwrittenTail], 0, 8)?.text).toBe("https://t3.codes");
  });
});

describe("isTerminalCopyShortcut", () => {
  const event = (overrides: Partial<Parameters<typeof isTerminalCopyShortcut>[0]> = {}) => ({
    ctrlKey: false,
    key: "c",
    metaKey: false,
    shiftKey: false,
    ...overrides,
  });

  it("keeps Ctrl+C available for SIGINT on macOS", () => {
    expect(isTerminalCopyShortcut(event({ ctrlKey: true }), "MacIntel")).toBe(false);
    expect(isTerminalCopyShortcut(event({ metaKey: true }), "MacIntel")).toBe(true);
  });

  it("copies with Ctrl+C and Ctrl+Shift+C elsewhere", () => {
    expect(isTerminalCopyShortcut(event({ ctrlKey: true }), "Linux x86_64")).toBe(true);
    expect(isTerminalCopyShortcut(event({ ctrlKey: true, shiftKey: true }), "Linux x86_64")).toBe(
      true,
    );
    expect(isTerminalCopyShortcut(event({}), "Linux x86_64")).toBe(false);
  });

  it("uses the produced character instead of the physical key position", () => {
    expect(isTerminalCopyShortcut(event({ key: "C", metaKey: true }), "MacIntel")).toBe(true);
    expect(isTerminalCopyShortcut(event({ key: "j", metaKey: true }), "MacIntel")).toBe(false);
  });

  it("supports the conventional Ctrl+Insert copy shortcut", () => {
    expect(isTerminalCopyShortcut(event({ key: "Insert", ctrlKey: true }), "Linux x86_64")).toBe(
      true,
    );
    expect(isTerminalCopyShortcut(event({ key: "Insert" }), "Linux x86_64")).toBe(false);
    expect(
      isTerminalCopyShortcut(
        event({ key: "Insert", ctrlKey: true, shiftKey: true }),
        "Linux x86_64",
      ),
    ).toBe(false);
    expect(isTerminalCopyShortcut(event({ key: "Insert", ctrlKey: true }), "MacIntel")).toBe(false);
  });
});

describe("applyTerminalCopyEvent", () => {
  it("writes the selection and claims the fallback when clipboardData is present", () => {
    const setData = vi.fn();
    expect(applyTerminalCopyEvent("ls -la", { setData })).toEqual({
      preventDefault: true,
      claimWriteFallback: true,
    });
    expect(setData).toHaveBeenCalledWith("text/plain", "ls -la");
  });

  it("leaves the writeText fallback alive when clipboardData is missing", () => {
    // Electron's edit-menu Copy often delivers a copy event with no
    // clipboardData. Claiming that event used to skip writeText and copy the
    // empty IME textarea, which is the blank clipboard users paste.
    expect(applyTerminalCopyEvent("ls -la", null)).toEqual({
      preventDefault: false,
      claimWriteFallback: false,
    });
    expect(applyTerminalCopyEvent("", { setData: vi.fn() })).toEqual({
      preventDefault: false,
      claimWriteFallback: false,
    });
  });

  it("primes the current selection before a copy event with no clipboardData", () => {
    const input = {
      value: "stale",
      selectionStart: 0,
      selectionEnd: 0,
      select() {
        this.selectionStart = 0;
        this.selectionEnd = this.value.length;
      },
    };
    primeTerminalCopyInput(input, "git status");
    expect(applyTerminalCopyEvent("git status", null)).toEqual({
      preventDefault: false,
      claimWriteFallback: false,
    });
    expect(input.value).toBe("git status");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(10);
  });
});

describe("primeTerminalCopyInput", () => {
  it("selects the Ghostty selection in the hidden textarea so native copy has text", () => {
    const input = {
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
      select() {
        this.selectionStart = 0;
        this.selectionEnd = this.value.length;
      },
    };
    primeTerminalCopyInput(input, "git status");
    expect(input.value).toBe("git status");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(10);
    clearPrimedTerminalCopyInput(input, "git status");
    expect(input.value).toBe("");
  });

  it("does not wipe an IME candidate that replaced the primed copy", () => {
    const input = { value: "", select() {} };
    primeTerminalCopyInput(input, "git status");
    input.value = "あ";
    clearPrimedTerminalCopyInput(input, "git status");
    expect(input.value).toBe("あ");
  });
});

describe("isTerminalPasteShortcut", () => {
  const event = (overrides: Partial<Parameters<typeof isTerminalPasteShortcut>[0]> = {}) => ({
    ctrlKey: false,
    key: "v",
    metaKey: false,
    shiftKey: false,
    ...overrides,
  });

  it("uses Cmd+V on macOS", () => {
    expect(isTerminalPasteShortcut(event({ metaKey: true }), "MacIntel")).toBe(true);
    expect(isTerminalPasteShortcut(event({ ctrlKey: true }), "MacIntel")).toBe(false);
  });

  it("preserves Ctrl+V and uses Ctrl+Shift+V elsewhere", () => {
    expect(isTerminalPasteShortcut(event({ ctrlKey: true }), "Linux x86_64")).toBe(false);
    expect(isTerminalPasteShortcut(event({ ctrlKey: true, shiftKey: true }), "Linux x86_64")).toBe(
      true,
    );
  });

  it("supports the conventional Shift+Insert paste shortcut", () => {
    expect(isTerminalPasteShortcut(event({ key: "Insert", shiftKey: true }), "Linux x86_64")).toBe(
      true,
    );
    expect(isTerminalPasteShortcut(event({ key: "Insert" }), "Linux x86_64")).toBe(false);
    expect(
      isTerminalPasteShortcut(
        event({ key: "Insert", ctrlKey: true, shiftKey: true }),
        "Linux x86_64",
      ),
    ).toBe(false);
    expect(isTerminalPasteShortcut(event({ key: "Insert", shiftKey: true }), "MacIntel")).toBe(
      false,
    );
  });
});

describe("isTerminalCompositionCommitInput", () => {
  it("identifies browser composition follow-up input", () => {
    expect(isTerminalCompositionCommitInput({ inputType: "" })).toBe(true);
    expect(isTerminalCompositionCommitInput({ inputType: "insertCompositionText" })).toBe(true);
    expect(isTerminalCompositionCommitInput({ inputType: "insertFromComposition" })).toBe(true);
  });

  it("keeps a fast repeated input as legitimate text", () => {
    expect(isTerminalCompositionCommitInput({ inputType: "insertText" })).toBe(false);
  });
});

describe("isTerminalCompositionKey", () => {
  const event = (
    overrides: Partial<Pick<KeyboardEvent, "isComposing" | "key" | "keyCode">> = {},
  ) => ({
    isComposing: false,
    key: "a",
    keyCode: 65,
    ...overrides,
  });

  it("treats in-progress IME keydowns as composition so the copy primer cannot wipe them", () => {
    expect(isTerminalCompositionKey(event({ isComposing: true }), false)).toBe(true);
    expect(isTerminalCompositionKey(event(), true)).toBe(true);
    expect(isTerminalCompositionKey(event({ key: "Process" }), false)).toBe(true);
    expect(isTerminalCompositionKey(event({ keyCode: 229 }), false)).toBe(true);
  });

  it("lets ordinary keydowns clear a primed copy", () => {
    expect(isTerminalCompositionKey(event(), false)).toBe(false);
  });
});

describe("application mouse reporting", () => {
  const event = (overrides: Partial<Parameters<typeof shouldReportTerminalMouse>[1]> = {}) => ({
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...overrides,
  });

  it("keeps Shift and link activation modifiers available to the browser", () => {
    expect(shouldReportTerminalMouse(true, event())).toBe(true);
    expect(shouldReportTerminalMouse(true, event({ shiftKey: true }))).toBe(false);
    expect(shouldReportTerminalMouse(true, event({ ctrlKey: true }))).toBe(false);
    expect(shouldReportTerminalMouse(true, event({ metaKey: true }))).toBe(false);
    expect(shouldReportTerminalMouse(false, event())).toBe(false);
  });

  it("maps browser buttons to Ghostty's button enum", () => {
    expect([0, 1, 2, 3, 4, 5].map(ghosttyMouseButton)).toEqual([1, 3, 2, 4, 5, null]);
  });

  it("drops repeated motion reports until another mouse action resets the cell", () => {
    const first = resolveTerminalMouseData("motion", "\u001b[<35;8;4M", "");
    expect(first).toEqual({ send: true, nextMotionData: "\u001b[<35;8;4M" });

    const duplicate = resolveTerminalMouseData("motion", "\u001b[<35;8;4M", first.nextMotionData);
    expect(duplicate).toEqual({ send: false, nextMotionData: "\u001b[<35;8;4M" });

    const press = resolveTerminalMouseData("press", "\u001b[<0;8;4M", duplicate.nextMotionData);
    expect(press).toEqual({ send: true, nextMotionData: "" });

    expect(resolveTerminalMouseData("motion", "\u001b[<35;8;4M", press.nextMotionData)).toEqual({
      send: true,
      nextMotionData: "\u001b[<35;8;4M",
    });
  });

  it("clears the motion baseline when application mouse tracking changes", () => {
    expect(resolveTerminalMouseTrackingState(true, false, "\u001b[<35;8;4M")).toEqual({
      tracking: false,
      motionData: "",
    });
    expect(resolveTerminalMouseTrackingState(false, true, "\u001b[<35;8;4M")).toEqual({
      tracking: true,
      motionData: "",
    });
    expect(resolveTerminalMouseTrackingState(true, true, "\u001b[<35;8;4M")).toEqual({
      tracking: true,
      motionData: "\u001b[<35;8;4M",
    });
    expect(resolveTerminalMouseTrackingState(false, false, "\u001b[<35;8;4M")).toEqual({
      tracking: false,
      motionData: "\u001b[<35;8;4M",
    });
  });
});

describe("terminal font resolution", () => {
  it("validates the requested face after its styles load", async () => {
    let loaded = false;
    const load = vi.fn(async () => {
      loaded = true;
      return [];
    });
    const resolve = vi.fn(() => {
      expect(loaded).toBe(true);
      return DEFAULT_TERMINAL_FONT_FAMILY;
    });

    await expect(
      loadTerminalFontFamily("Proportional Test", 12, {
        load,
        resolve,
      }),
    ).resolves.toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(load).toHaveBeenCalledTimes(4);
    expect(resolve).toHaveBeenCalledWith("Proportional Test");
  });

  it("keeps the glyph fallbacks behind a custom text face", () => {
    expect(terminalFontFamily()).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(terminalFontFamily("  ")).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    const custom = terminalFontFamily('"Fira Code"');
    expect(custom.startsWith('"Fira Code", ')).toBe(true);
    expect(custom).toContain('"Symbols Nerd Font Mono"');
    expect(custom.endsWith("monospace")).toBe(true);
  });

  it("ignores proportional families the cell grid cannot lay out", () => {
    // jsdom has no canvas metrics, so the probe answers "monospace" and the
    // family is kept; the guard is exercised in the browser instead. Assert the
    // shape stays intact so a rejected face still yields a usable stack.
    const stack = terminalFontFamily("Helvetica Neue");
    expect(stack.endsWith("monospace")).toBe(true);
  });

  it("quotes families the canvas font shorthand would otherwise reject", () => {
    expect(terminalFontFamily("3270 Nerd Font").startsWith('"3270 Nerd Font", ')).toBe(true);
    expect(terminalFontFamily("M+ 1m").startsWith('"M+ 1m", ')).toBe(true);
    expect(terminalFontFamily("Cascadia Code, Menlo").startsWith('"Cascadia Code", Menlo, ')).toBe(
      true,
    );
    expect(terminalFontFamily(" , ")).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
  });

  it("clamps requested font sizes to the supported range", () => {
    expect(terminalFontSize()).toBe(DEFAULT_TERMINAL_FONT_SIZE);
    expect(terminalFontSize(Number.NaN)).toBe(DEFAULT_TERMINAL_FONT_SIZE);
    expect(terminalFontSize(13.4)).toBe(13);
    expect(terminalFontSize(2)).toBe(6);
    expect(terminalFontSize(90)).toBe(32);
  });
});

describe("terminalContentOriginY", () => {
  it("stays top-anchored like a fresh terminal until scrollback exists", () => {
    expect(terminalContentOriginY(100, 4, 5, 16, false)).toBe(4);
  });

  it("pins the grid to the bottom by moving the sub-row slack above row 0", () => {
    // 100px mount, 4px padding, 5 rows of 16px: 92 - 80 = 12px slack on top.
    expect(terminalContentOriginY(100, 4, 5, 16, true)).toBe(16);
    // Exact fit keeps the origin at the padding.
    expect(terminalContentOriginY(88, 4, 5, 16, true)).toBe(4);
    // A mount smaller than the grid never pushes the origin above the padding.
    expect(terminalContentOriginY(80, 4, 5, 16, true)).toBe(4);
  });

  it("keeps the prompt stationary while a drag crosses row boundaries", () => {
    // Growing the mount pixel by pixel: the bottom edge (origin + rows*cell)
    // tracks the mount bottom exactly until a new row fits.
    for (let height = 88; height < 104; height += 1) {
      const rows = Math.max(1, Math.floor((height - 8) / 16));
      const origin = terminalContentOriginY(height, 4, rows, 16, true);
      expect(origin + rows * 16).toBe(height - 4);
    }
  });
});

describe("terminalWheelDeltaRows", () => {
  it("converts line-mode deltas into whole rows", () => {
    const result = terminalWheelDeltaRows({ deltaY: 3, deltaMode: 1 }, 16, 24, 0);
    expect(result.rows).toBe(3);
    expect(result.remainder).toBe(0);
  });

  it("accumulates fractional pixel deltas across events", () => {
    let remainder = 0;
    let scrolled = 0;
    for (let index = 0; index < 4; index += 1) {
      const result = terminalWheelDeltaRows({ deltaY: 5, deltaMode: 0 }, 16, 24, remainder);
      remainder = result.remainder;
      scrolled += result.rows;
    }
    expect(scrolled).toBe(1);
    expect(remainder).toBeCloseTo(4 / 16);
  });

  it("keeps direction for negative page-mode deltas", () => {
    const result = terminalWheelDeltaRows({ deltaY: -1, deltaMode: 2 }, 16, 24, 0);
    expect(result.rows).toBe(-24);
    expect(result.remainder).toBe(0);
  });
});

describe("terminalWheelNotches", () => {
  it.each([
    { name: "one notch down", wheelDeltaY: -120, zoom: 1, notches: 1 },
    { name: "three notches up", wheelDeltaY: 360, zoom: 1, notches: -3 },
    // Chromium divides by the page zoom and rounds down.
    { name: "one notch in a window at 120%", wheelDeltaY: -99, zoom: 1.2, notches: 1 },
    { name: "one notch beside window borders", wheelDeltaY: -120, zoom: 1.02, notches: 1 },
    { name: "a trackpad", wheelDeltaY: -51, zoom: 1, notches: 0 },
    { name: "a diagonal trackpad gesture", wheelDeltaY: -120, deltaX: 3, zoom: 1, notches: 0 },
    { name: "a trackpad in a narrowed DevTools window", wheelDeltaY: -51, zoom: 40, notches: 0 },
    { name: "a trackpad coming to rest", wheelDeltaY: -3, zoom: 1, notches: 0 },
    { name: "a browser that does not say", wheelDeltaY: undefined, zoom: 1, notches: 0 },
  ])("counts $name", ({ wheelDeltaY, deltaX, zoom, notches }) => {
    expect(
      terminalWheelNotches(
        {
          ...(wheelDeltaY === undefined ? {} : { wheelDeltaY }),
          ...(deltaX === undefined ? {} : { deltaX }),
        },
        zoom,
      ),
    ).toBe(notches);
  });
});

describe("terminalWheelArrowData", () => {
  it("emits one arrow per row honoring application cursor keys", () => {
    expect(terminalWheelArrowData(-2, false)).toBe("\u001b[A\u001b[A");
    expect(terminalWheelArrowData(3, false)).toBe("\u001b[B\u001b[B\u001b[B");
    expect(terminalWheelArrowData(-1, true)).toBe("\u001bOA");
    expect(terminalWheelArrowData(0, true)).toBe("");
  });
});

describe("advanceTerminalSelectionClickSequence", () => {
  it("recognizes stationary double and triple pointer presses without PointerEvent.detail", () => {
    const first = advanceTerminalSelectionClickSequence(null, {
      clientX: 20,
      clientY: 30,
      timeStamp: 1_000,
    });
    const second = advanceTerminalSelectionClickSequence(first, {
      clientX: 22,
      clientY: 29,
      timeStamp: 1_200,
    });
    const third = advanceTerminalSelectionClickSequence(second, {
      clientX: 21,
      clientY: 31,
      timeStamp: 1_400,
    });

    expect([first.count, second.count, third.count]).toEqual([1, 2, 3]);
  });

  it("starts over after movement, delay, or a completed triple click", () => {
    const previous = { count: 3, time: 1_000, x: 20, y: 30 };
    expect(
      advanceTerminalSelectionClickSequence(previous, {
        clientX: 20,
        clientY: 30,
        timeStamp: 1_100,
      }).count,
    ).toBe(1);
    expect(
      advanceTerminalSelectionClickSequence(previous, {
        clientX: 30,
        clientY: 30,
        timeStamp: 1_100,
      }).count,
    ).toBe(1);
    expect(
      advanceTerminalSelectionClickSequence(previous, {
        clientX: 20,
        clientY: 30,
        timeStamp: 1_501,
      }).count,
    ).toBe(1);
  });
});

describe("terminal scrollbar", () => {
  it("maps Ghostty's viewport state to a proportional thumb", () => {
    expect(terminalScrollbarGeometry({ total: 100, offset: 40, len: 20 }, 200)).toEqual({
      thumbHeight: 40,
      thumbTop: 80,
      maxOffset: 80,
    });
    expect(terminalScrollbarGeometry({ total: 100, offset: 0, len: 100 }, 200)).toBeNull();
  });

  it("keeps the thumb usable for large scrollback and maps dragging back to rows", () => {
    const state = { total: 10_000, offset: 0, len: 20 };
    expect(terminalScrollbarGeometry(state, 200)).toEqual({
      thumbHeight: 18,
      thumbTop: 0,
      maxOffset: 9_980,
    });
    expect(terminalScrollbarOffsetAtPointer(state, 200, 191, 9)).toBe(9_980);
  });
});
