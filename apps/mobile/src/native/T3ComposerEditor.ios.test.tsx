// @vitest-environment jsdom
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  fontScale: 1,
  readState: vi.fn(),
  applyAutocorrect: vi.fn(),
  corrector: null as null | {
    correct: (request: { text: string; wordStart: number; wordEnd: number }) => Promise<unknown>;
    learnWord: (word: string) => void;
  },
  props: {} as Record<string, any>,
  flatten(style: any): Record<string, any> {
    return Array.isArray(style)
      ? Object.assign({}, ...style.map((entry) => harness.flatten(entry)))
      : (style ?? {});
  },
}));
vi.mock("expo", async () => {
  const { useImperativeHandle } = await import("react");
  return {
    requireNativeView: () => (props: Record<string, any>) => {
      useImperativeHandle(props.ref, () => ({
        readState: harness.readState,
        applyAutocorrect: harness.applyAutocorrect,
      }));
      harness.props = props;
      return null;
    },
  };
});
vi.mock("react-native", () => ({
  StyleSheet: { flatten: harness.flatten },
  useWindowDimensions: () => ({ fontScale: harness.fontScale }),
}));
vi.mock("../lib/markdownFileIcons", () => ({
  markdownFileIconSource: vi.fn(),
  markdownIconAssetUri: vi.fn(),
}));
vi.mock("../lib/markdownLinks", () => ({ resolveMarkdownFileIcon: vi.fn() }));
vi.mock("../lib/composerAutocorrectHost", () => ({
  composerAutocorrectHost: { getCorrector: () => harness.corrector, learnWord: vi.fn() },
}));
vi.mock("../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({
    "--color-primary": "#4f46e5",
    "--color-composer-surface": "#ffffff",
    "--color-screen": "#ffffff",
  }),
}));
vi.mock("../lib/nativeComposerTheme", () => ({ createNativeComposerTheme: () => ({}) }));
vi.mock("../lib/useFontFamily", () => ({ useFontFamily: () => "DMSans-Regular" }));
vi.mock("../features/settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({ fontSize: 16, lineHeight: 22 }),
}));

import { ComposerEditor } from "./T3ComposerEditor.ios";
import { EXPANDED_COMPOSER_EDITOR_STYLE } from "./composerEditorLayout";

let root: Root;
const onChangeText = vi.fn();
function render() {
  act(() =>
    root.render(
      <ComposerEditor
        value="draft"
        onChangeText={onChangeText}
        style={EXPANDED_COMPOSER_EDITOR_STYLE}
        contentInsetVertical={0}
      />,
    ),
  );
}
function resize(height: number) {
  act(() => harness.props.onComposerContentSizeChange({ nativeEvent: { width: 300, height } }));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.fontScale = 1;
  harness.readState.mockReset();
  harness.applyAutocorrect.mockReset();
  harness.corrector = null;
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

describe("iOS native composer sizing", () => {
  it("uses native measurements to grow, cap, and shrink the actual editor", () => {
    render();
    expect(harness.flatten(harness.props.style).height).toBe(36);
    resize(44);
    expect(harness.flatten(harness.props.style).height).toBe(44);
    resize(110);
    expect(harness.flatten(harness.props.style).height).toBe(110);
    resize(400);
    expect(harness.flatten(harness.props.style).height).toBe(160);
    resize(22);
    expect(harness.flatten(harness.props.style).height).toBe(36);
  });

  it("updates the custom UIKit font and line height when the iOS text size changes", () => {
    render();
    expect(harness.props.fontSize).toBe(16);
    harness.fontScale = 2;
    render();
    expect(harness.props.fontSize).toBe(32);
    expect(harness.props.lineHeight).toBe(44);
    expect(harness.flatten(harness.props.style).height).toBe(44);
  });
});

describe("iOS native composer clear after send", () => {
  function mountControlled({ follows = true } = {}) {
    const changes: string[] = [];
    let setValue: (value: string) => void = () => {};
    function Parent() {
      const [value, set] = useState("");
      setValue = set;
      return (
        <ComposerEditor
          value={value}
          onChangeText={(next) => {
            changes.push(next);
            if (follows) set(next);
          }}
        />
      );
    }
    act(() => root.render(<Parent />));
    const native = (eventCount: number, value: string, resetSequence?: number, resetAck = false) =>
      act(() =>
        harness.props.onComposerChange({
          nativeEvent: {
            eventCount,
            value,
            selection: { start: value.length, end: value.length },
            ...(resetSequence === undefined ? {} : { resetSequence }),
            ...(resetAck ? { resetAck } : {}),
          },
        }),
      );
    const document = () => JSON.parse(harness.props.controlledDocumentJson);
    return {
      changes,
      native,
      document,
      clear: () => act(() => setValue("")),
      restore: (value: string) => act(() => setValue(value)),
    };
  }

  it("wins over an autocorrection iOS commits while the clear is on its way", () => {
    const composer = mountControlled();
    composer.native(1, "so i can use if", 0);
    // The app sends the draft and clears it.
    composer.clear();
    expect(composer.document()).toMatchObject({ value: "", resetSequence: 1 });
    // The keyboard commits its pending "if" -> "it" before the clear lands.
    composer.native(2, "so i can use it", 0);
    expect(composer.changes).toEqual(["so i can use if"]);
    expect(composer.document().value).toBe("");
    // The editor applied the clear and confirms it; typing after that counts again.
    composer.native(3, "", 1, true);
    expect(composer.document()).toMatchObject({ value: "", mostRecentEventCount: 3 });
    composer.native(4, "n", 1);
    expect(composer.changes).toEqual(["so i can use if", "n"]);
  });

  it("keeps a draft the parent restores before the editor confirms the clear", () => {
    const composer = mountControlled();
    composer.native(1, "hello", 0);
    composer.clear();
    expect(composer.document().resetSequence).toBe(1);
    // The send failed and the app put the message back before the confirmation arrived.
    composer.restore("hello");
    composer.native(2, "", 1, true);
    expect(composer.changes).toEqual(["hello"]);
    // Re-sent at the confirmed revision, so the editor applies it.
    expect(composer.document()).toMatchObject({
      value: "hello",
      mostRecentEventCount: 2,
      resetSequence: 1,
    });
  });

  it("gives each reset its own window for dropping earlier events", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const composer = mountControlled();
      composer.native(1, "a", 0);
      composer.clear();
      composer.native(2, "ab", 0); // dropped; starts reset 1's window
      now.mockReturnValue(5_000);
      composer.restore("b");
      composer.clear(); // reset 2, while reset 1 was never confirmed
      composer.native(3, "abc", 1);
      expect(composer.changes).toEqual(["a"]);
    } finally {
      now.mockRestore();
    }
  });

  it("listens again when the editor never confirms a reset", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const composer = mountControlled();
      composer.native(1, "a", 0);
      composer.clear();
      composer.native(2, "ab", 0); // dropped; the wait starts here
      now.mockReturnValue(2_999);
      composer.native(3, "abc", 0);
      expect(composer.changes).toEqual(["a"]);
      now.mockReturnValue(3_000);
      composer.native(4, "abcd", 0);
      expect(composer.changes).toEqual(["a", "abcd"]);
    } finally {
      now.mockRestore();
    }
  });

  it("never resets when the parent lags the first keystroke", () => {
    const composer = mountControlled({ follows: false });
    composer.native(1, "a", 0);
    expect(composer.document().resetSequence).toBe(0);
  });

  it("treats the user deleting everything as typing, not a reset", () => {
    const composer = mountControlled();
    composer.native(1, "abc", 0);
    composer.native(2, "", 0);
    expect(composer.document().resetSequence).toBe(0);
    composer.native(3, "x", 0);
    expect(composer.changes).toEqual(["abc", "", "x"]);
  });
});

it("drops old typing synchronously when an already-empty draft is sent or discarded", () => {
  let generation = 0;
  const changes = vi.fn();
  const render = () =>
    act(() =>
      root.render(
        <ComposerEditor value="" readResetGeneration={() => generation} onChangeText={changes} />,
      ),
    );
  render();
  const staleChange = harness.props.onComposerChange;
  generation++;
  act(() =>
    staleChange({
      nativeEvent: {
        value: "late",
        eventCount: 1,
        resetSequence: 0,
        selection: { start: 4, end: 4 },
      },
    }),
  );
  expect(changes).not.toHaveBeenCalled();
  render();
  const reset = JSON.parse(harness.props.controlledDocumentJson).resetSequence;
  expect(reset).toBe(1);
  act(() =>
    harness.props.onComposerChange({
      nativeEvent: {
        value: "",
        eventCount: 2,
        resetSequence: reset,
        resetAck: true,
        selection: { start: 0, end: 0 },
      },
    }),
  );
  act(() =>
    harness.props.onComposerChange({
      nativeEvent: {
        value: "new",
        eventCount: 3,
        resetSequence: reset,
        selection: { start: 3, end: 3 },
      },
    }),
  );
  expect(changes).toHaveBeenCalledExactlyOnceWith("new");
});

it("sees the owner's reset through one stable reader function", () => {
  let generation = 0;
  // A memoized owner hands over the same reader on every render.
  const readResetGeneration = () => generation;
  const changes = vi.fn();
  const render = () =>
    act(() =>
      root.render(
        <ComposerEditor
          value=""
          readResetGeneration={readResetGeneration}
          onChangeText={changes}
        />,
      ),
    );
  const change = (nativeEvent: Record<string, unknown>) =>
    act(() => harness.props.onComposerChange({ nativeEvent }));
  render();
  generation++;
  render();
  expect(JSON.parse(harness.props.controlledDocumentJson).resetSequence).toBe(1);
  change({
    value: "",
    eventCount: 1,
    resetSequence: 1,
    resetAck: true,
    selection: { start: 0, end: 0 },
  });
  change({ value: "new", eventCount: 2, resetSequence: 1, selection: { start: 3, end: 3 } });
  expect(changes).toHaveBeenCalledExactlyOnceWith("new");
});

it("keeps sent text gone when an autocorrection lands after the owner's clear", () => {
  let generation = 0;
  const changes: string[] = [];
  let setValue: (value: string) => void = () => {};
  function Parent() {
    const [value, set] = useState("");
    setValue = set;
    return (
      <ComposerEditor
        value={value}
        readResetGeneration={() => generation}
        onChangeText={(next) => {
          changes.push(next);
          set(next);
        }}
      />
    );
  }
  act(() => root.render(<Parent />));
  const native = (eventCount: number, value: string, resetSequence: number, resetAck = false) =>
    act(() =>
      harness.props.onComposerChange({
        nativeEvent: {
          eventCount,
          value,
          resetSequence,
          selection: { start: value.length, end: value.length },
          ...(resetAck ? { resetAck } : {}),
        },
      }),
    );
  const document = () => JSON.parse(harness.props.controlledDocumentJson);
  native(1, "so i can use if", 0);
  // Sending marks the reset and empties the draft in one go.
  generation++;
  act(() => setValue(""));
  expect(document()).toMatchObject({ value: "", resetSequence: 1, isNativeEcho: false });
  // The keyboard commits "if" -> "it" before the clear reaches the editor.
  native(2, "so i can use it", 0);
  expect(document().value).toBe("");
  native(3, "", 1, true);
  native(4, "n", 1);
  expect(changes).toEqual(["so i can use if", "n"]);
  expect(document()).toMatchObject({ value: "n", mostRecentEventCount: 4, isNativeEcho: true });
});

it("applies a restored draft on mount with its chips, then follows typing", () => {
  function Parent() {
    const [value, setValue] = useState("see @README.md now");
    return <ComposerEditor value={value} onChangeText={setValue} />;
  }
  act(() => root.render(<Parent />));
  const document = () => JSON.parse(harness.props.controlledDocumentJson);
  const chips = () =>
    JSON.parse(document().tokensJson).map((token: Record<string, unknown>) => [
      token.source,
      token.start,
      token.end,
    ]);
  // The native editor mounts empty, so the draft must arrive as text to apply, not as an echo.
  expect(document()).toMatchObject({
    value: "see @README.md now",
    mostRecentEventCount: 0,
    isNativeEcho: false,
  });
  expect(chips()).toEqual([["@README.md", 4, 14]]);
  act(() =>
    harness.props.onComposerChange({
      nativeEvent: {
        eventCount: 1,
        value: "see @README.md now!",
        selection: { start: 19, end: 19 },
      },
    }),
  );
  expect(document()).toMatchObject({
    value: "see @README.md now!",
    mostRecentEventCount: 1,
    isNativeEcho: true,
  });
  expect(chips()).toEqual([["@README.md", 4, 14]]);
});

it("keeps a render that lags fast typing behind the editor's revision", () => {
  const changes: string[] = [];
  let setValue: (value: string) => void = () => {};
  function Parent() {
    const [value, set] = useState("");
    setValue = set;
    return (
      <ComposerEditor
        value={value}
        onChangeText={(next) => {
          changes.push(next);
          // This parent only catches up with the first keystroke.
          if (next === "h") set(next);
        }}
      />
    );
  }
  act(() => root.render(<Parent />));
  const document = () => JSON.parse(harness.props.controlledDocumentJson);
  // Two keystrokes reach JS before React renders either.
  act(() => {
    harness.props.onComposerChange({
      nativeEvent: { eventCount: 1, value: "h", selection: { start: 1, end: 1 } },
    });
    harness.props.onComposerChange({
      nativeEvent: { eventCount: 2, value: "hi", selection: { start: 2, end: 2 } },
    });
  });
  expect(changes).toEqual(["h", "hi"]);
  // Stamped at the first keystroke's revision, so the editor rejects it and keeps "hi".
  expect(document()).toMatchObject({ value: "h", mostRecentEventCount: 1, isNativeEcho: false });
  act(() => setValue("hi"));
  expect(document()).toMatchObject({ value: "hi", mostRecentEventCount: 2, isNativeEcho: true });
});

it("keeps a chip at the end of the draft once a space confirmed it", () => {
  const render = (value: string) =>
    act(() => root.render(<ComposerEditor value={value} onChangeText={vi.fn()} />));
  const chips = () =>
    JSON.parse(JSON.parse(harness.props.controlledDocumentJson).tokensJson).map(
      (token: Record<string, unknown>) => [token.source, token.start, token.end],
    );
  // Half typed: still plain text.
  render("open @README.md");
  expect(chips()).toEqual([]);
  render("open @README.md ");
  expect(chips()).toEqual([["@README.md", 5, 15]]);
  // Deleting the space leaves the confirmed chip a chip, and so does typing on after it.
  render("open @README.md");
  expect(chips()).toEqual([["@README.md", 5, 15]]);
  render("open @README.md and");
  expect(chips()).toEqual([["@README.md", 5, 15]]);
});

it("flushes final native text but never acknowledges past an undelivered paste", async () => {
  const ref = createRef<import("./T3ComposerEditor.types").ComposerEditorHandle>();
  const changes = vi.fn();
  act(() => root.render(<ComposerEditor ref={ref} value="teh" onChangeText={changes} />));
  harness.readState.mockResolvedValue({
    value: "the",
    eventCount: 1,
    resetSequence: 0,
    pasteEventCount: 0,
    selection: { start: 3, end: 3 },
  });
  await act(() => ref.current!.flushPendingInput());
  expect(changes).toHaveBeenCalledWith("the");
  changes.mockClear();
  harness.readState.mockResolvedValue({
    value: "paste target",
    eventCount: 3,
    resetSequence: 0,
    pasteEventCount: 2,
    selection: { start: 12, end: 12 },
  });
  await act(() => ref.current!.flushPendingInput());
  expect(changes).not.toHaveBeenCalled();
});

it("fixes a finished word through the editor and underlines it", async () => {
  harness.corrector = {
    learnWord: vi.fn(),
    correct: async (request) => ({
      start: request.wordStart,
      end: request.wordEnd,
      original: "thsi",
      replacement: "this",
      confidence: 0.9,
    }),
  };
  harness.applyAutocorrect.mockResolvedValue(true);
  function Parent() {
    const [value, setValue] = useState("");
    return <ComposerEditor value={value} onChangeText={setValue} fixTypos />;
  }
  act(() => root.render(<Parent />));
  const native = (eventCount: number, value: string) =>
    act(() =>
      harness.props.onComposerChange({
        nativeEvent: { eventCount, value, selection: { start: value.length, end: value.length } },
      }),
    );
  native(1, "thsi");
  native(2, "thsi ");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(harness.applyAutocorrect).toHaveBeenCalledWith({
    start: 0,
    end: 4,
    original: "thsi",
    replacement: "this",
    backspaceUndoes: true,
  });
  native(3, "this ");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(JSON.parse(harness.props.autocorrectMarksJson).marks).toEqual([
    { start: 0, end: 4, original: "thsi", replacement: "this" },
  ]);
});

it("sends a clean empty reset to the native view after removing attached image references", () => {
  const changes = vi.fn();
  const render = (value: string) =>
    act(() =>
      root.render(<ComposerEditor value={value} placeholder="Reply…" onChangeText={changes} />),
    );
  const doc = () => JSON.parse(harness.props.controlledDocumentJson);

  render("");
  // Type and delete a letter first so native snapshots hold an earlier empty value.
  act(() =>
    harness.props.onComposerChange({
      nativeEvent: { value: "a", eventCount: 1, selection: { start: 1, end: 1 } },
    }),
  );
  render("a");
  act(() =>
    harness.props.onComposerChange({
      nativeEvent: { value: "", eventCount: 2, selection: { start: 0, end: 0 } },
    }),
  );
  render("");

  // Attach two images, then remove them one by one until the draft text is empty again.
  render("![one.png](t3-context://v1/image/image_1) ![two.png](t3-context://v1/image/image_2) ");
  expect(doc()).toMatchObject({ isNativeEcho: false });
  render("![two.png](t3-context://v1/image/image_2) ");
  render("");
  expect(doc()).toMatchObject({ value: "", isNativeEcho: false, resetSequence: 1 });
  expect(harness.props.placeholder).toBe("Reply…");
});
