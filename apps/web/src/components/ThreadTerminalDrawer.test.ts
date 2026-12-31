import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  applyTerminalAttachStreamEvent,
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
} from "@t3tools/client-runtime/state/terminal";

import {
  clampDrawerHeight,
  resolveDrawerHeightBounds,
  shouldClearTerminalSelectionAction,
  shouldHandleTerminalExit,
  terminalContextMenuItems,
  synchronizeTerminalOutput,
  terminalSelectionLineRange,
  terminalSelectionMenuItems,
  terminalThemeFromApp,
} from "./ThreadTerminalDrawer";

describe("terminal selection menus", () => {
  it("omits Add to chat when the terminal has no chat target", () => {
    expect(terminalSelectionMenuItems().map(({ id }) => id)).toEqual(["add-to-chat", "copy"]);
    expect(terminalContextMenuItems({ hasSelection: true }).map(({ id }) => id)).toEqual([
      "add-to-chat",
      "copy",
      "paste",
      "select-all",
      "scroll-to-bottom",
    ]);

    expect(terminalSelectionMenuItems({ canAddToChat: false }).map(({ id }) => id)).toEqual([
      "copy",
    ]);
    expect(
      terminalContextMenuItems({ hasSelection: true, canAddToChat: false }).map(({ id }) => id),
    ).toEqual(["copy", "paste", "select-all", "scroll-to-bottom"]);
  });

  it("keeps local viewing actions available to a read-only observer", () => {
    const items = terminalContextMenuItems({ hasSelection: false, readOnly: true });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual([
      "add-to-chat",
      "copy",
      "paste",
    ]);
    expect(items.filter((item) => !item.disabled).map((item) => item.id)).toEqual([
      "select-all",
      "scroll-to-bottom",
    ]);
  });
});

describe("terminalThemeFromApp", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses terminal colors inherited by the mount instead of a light document theme", () => {
    const root = { classList: { contains: () => false } };
    const body = {};
    const drawer = {};
    let canvasColor = "#000";
    const colors: Record<string, [number, number, number, number]> = {
      "#000": [0, 0, 0, 255],
      "#fff": [255, 255, 255, 255],
      "#ddd": [221, 221, 221, 255],
      "#111": [17, 17, 17, 255],
    };

    vi.stubGlobal("document", {
      documentElement: root,
      body,
      querySelector: () => drawer,
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          clearRect: () => undefined,
          fillRect: () => undefined,
          get fillStyle() {
            return canvasColor;
          },
          set fillStyle(value: string) {
            canvasColor = value;
          },
          getImageData: () => ({ data: colors[canvasColor] ?? [0, 0, 0, 0] }),
        }),
      }),
    });
    vi.stubGlobal("getComputedStyle", (element: object) => {
      const local = element === drawer;
      const values = local
        ? {
            "--terminal-background": "#000",
            "--terminal-foreground": "#fff",
            "--terminal-cursor": "#ddd",
            "--terminal-selection-background": "rgba(255, 255, 255, 0.2)",
          }
        : {
            "--terminal-background": "#fff",
            "--terminal-foreground": "#111",
          };
      return {
        backgroundColor: local ? "#000" : "#fff",
        color: local ? "#fff" : "#111",
        colorScheme: local ? "dark" : "light",
        getPropertyValue: (name: string) => values[name as keyof typeof values] ?? "",
      };
    });

    const theme = terminalThemeFromApp();

    expect(theme.background).toEqual({ r: 0, g: 0, b: 0 });
    expect(theme.foreground).toEqual({ r: 255, g: 255, b: 255 });
    expect(theme.cursor).toEqual({ r: 221, g: 221, b: 221 });
  });
});

describe("terminal selection actions", () => {
  it("clears a pending or currently owned menu when the selection disappears", () => {
    expect(
      shouldClearTerminalSelectionAction({
        actionPending: true,
        openMenuRequestId: null,
        currentRequestId: 4,
      }),
    ).toBe(true);
    expect(
      shouldClearTerminalSelectionAction({
        actionPending: false,
        openMenuRequestId: 4,
        currentRequestId: 4,
      }),
    ).toBe(true);
  });

  it("does not let an old selection popup cancel its replacement right-click menu", () => {
    expect(
      shouldClearTerminalSelectionAction({
        actionPending: false,
        openMenuRequestId: 3,
        currentRequestId: 4,
      }),
    ).toBe(false);
    expect(
      shouldClearTerminalSelectionAction({
        actionPending: false,
        openMenuRequestId: null,
        currentRequestId: 4,
      }),
    ).toBe(false);
  });

  it("uses Ghostty's physical screen range for visually wrapped selections", () => {
    expect(
      terminalSelectionLineRange({
        start: { y: 4 },
        end: { y: 6 },
      }),
    ).toEqual({ lineStart: 5, lineEnd: 7 });
  });

  it("handles an exit that lands while the terminal surface is still loading", () => {
    expect(shouldHandleTerminalExit("exited", "running", false, 1)).toBe(true);
    expect(shouldHandleTerminalExit("exited", "exited", false, 1)).toBe(false);
    expect(shouldHandleTerminalExit("closed", "running", true, 1)).toBe(false);
  });

  it.each(["closed", "exited"] as const)("ignores an unsynchronized %s seed", (status) => {
    expect(shouldHandleTerminalExit(status, "running", false, 0)).toBe(false);
    expect(shouldHandleTerminalExit(status, "running", false, 1)).toBe(true);
  });
});

it("retains visible output and selection until a replacement subscription receives its snapshot", () => {
  const terminal = { resetAndWrite: vi.fn(), write: vi.fn(), clearSelection: vi.fn() };
  const snapshot = {
    threadId: "thread",
    terminalId: "term-1",
    cwd: "/repo",
    worktreePath: null,
    status: "running" as const,
    pid: 123,
    history: "host output",
    exitCode: null,
    exitSignal: null,
    label: "Terminal 1",
    updatedAt: "2026-09-05T00:00:00.000Z",
  };
  const attached = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
    type: "snapshot",
    snapshot,
  });
  const cursor = synchronizeTerminalOutput(terminal, attached, INITIAL_TERMINAL_OUTPUT_CURSOR);
  expect(terminal.resetAndWrite).toHaveBeenLastCalledWith("host output");
  terminal.resetAndWrite.mockClear();
  terminal.clearSelection.mockClear();

  const pending = combineTerminalSessionState(
    { ...snapshot, hasRunningSubprocess: false },
    EMPTY_TERMINAL_BUFFER_STATE,
  );
  expect(pending.status).toBe("running");
  expect(synchronizeTerminalOutput(terminal, pending, cursor)).toBe(cursor);
  expect(terminal.resetAndWrite).not.toHaveBeenCalled();
  expect(terminal.write).not.toHaveBeenCalled();
  expect(terminal.clearSelection).not.toHaveBeenCalled();

  const observed = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
    type: "snapshot",
    snapshot: { ...snapshot, history: "host output\nobserved output" },
  });
  const observedCursor = synchronizeTerminalOutput(terminal, observed, cursor);
  expect(terminal.resetAndWrite).toHaveBeenLastCalledWith("host output\nobserved output");

  const cleared = applyTerminalAttachStreamEvent(observed, {
    type: "cleared",
    threadId: "thread",
    terminalId: "term-1",
  });
  synchronizeTerminalOutput(terminal, cleared, observedCursor);
  expect(terminal.resetAndWrite).toHaveBeenLastCalledWith("");
});

it("keeps marked words while the program goes on printing", () => {
  const terminal = { resetAndWrite: vi.fn(), write: vi.fn(), clearSelection: vi.fn() };
  const started = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
    type: "snapshot",
    snapshot: {
      threadId: "thread",
      terminalId: "term-1",
      cwd: "/repo",
      worktreePath: null,
      status: "running",
      pid: 123,
      history: "first line",
      exitCode: null,
      exitSignal: null,
      label: "Terminal 1",
      updatedAt: "2026-09-05T00:00:00.000Z",
    },
  });
  const cursor = synchronizeTerminalOutput(terminal, started, INITIAL_TERMINAL_OUTPUT_CURSOR);
  expect(terminal.clearSelection).toHaveBeenCalledOnce();
  const printed = applyTerminalAttachStreamEvent(started, {
    type: "output",
    threadId: "thread",
    terminalId: "term-1",
    data: "second line",
  });
  synchronizeTerminalOutput(terminal, printed, cursor);
  expect(terminal.write).toHaveBeenCalledExactlyOnceWith("second line");
  expect(terminal.clearSelection).toHaveBeenCalledOnce();
});

describe("resolveDrawerHeightBounds and clampDrawerHeight", () => {
  it("reserves room for the chat header and composer inside stacked split panes and short windows", () => {
    // Stacked split pane at 1280x800 (~398px tall): must leave room above the drawer.
    const splitBounds = resolveDrawerHeightBounds(398);
    expect(splitBounds.maxHeight).toBeLessThanOrEqual(160);
    expect(clampDrawerHeight(280, splitBounds)).toBe(splitBounds.maxHeight);

    // 700x560 at 150% zoom (~373px CSS viewport): must not push composer over the header.
    const zoomedBounds = resolveDrawerHeightBounds(373);
    expect(zoomedBounds.maxHeight).toBeLessThanOrEqual(140);
    expect(clampDrawerHeight(280, zoomedBounds)).toBe(zoomedBounds.maxHeight);

    // 1512x945 at 200% zoom: header (52px) and composer (126px) leave room for lines of the chat.
    const doubled = resolveDrawerHeightBounds(472);
    expect(472 - clampDrawerHeight(280, doubled) - 52 - 126).toBeGreaterThan(120);
    expect(472 - clampDrawerHeight(0, doubled) - 52 - 126).toBeGreaterThan(180);
    // A pane that grows never makes the terminal smaller.
    const heights = Array.from({ length: 800 }, (_, index) =>
      resolveDrawerHeightBounds(index + 200),
    );
    expect(heights.every((next, i) => i === 0 || next.maxHeight >= heights[i - 1]!.maxHeight)).toBe(
      true,
    );

    // Normal 800px window preserves the full comfortable drag range.
    const normalBounds = resolveDrawerHeightBounds(800);
    expect(normalBounds.minHeight).toBe(180);
    expect(normalBounds.maxHeight).toBeGreaterThanOrEqual(550);
    expect(clampDrawerHeight(280, normalBounds)).toBe(280);

    // Tiny pane still stays positive and usable.
    const tinyBounds = resolveDrawerHeightBounds(250);
    expect(tinyBounds.maxHeight).toBeGreaterThanOrEqual(96);
    expect(tinyBounds.minHeight).toBeLessThanOrEqual(tinyBounds.maxHeight);
  });
});
