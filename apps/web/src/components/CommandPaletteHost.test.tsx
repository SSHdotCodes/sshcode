// @vitest-environment jsdom

import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  useParams: () => null,
}));
vi.mock("../state/server", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_RESOLVED_KEYBINDINGS } = await import("@t3tools/shared/keybindings");
  return {
    ...(await importOriginal<typeof import("../state/server")>()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS),
  };
});
/** The palette's own chunk, which arrives when the test says so. */
function makeChunk() {
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  return { arrived, arrive };
}
let chunk: ReturnType<typeof makeChunk>;
vi.mock("../lib/lazyWithPreload", async (importOriginal) => {
  const { lazy, Suspense, useState } = await import("react");
  const { CommandDialogPopup } = await import("./ui/command");
  type Props = { readonly opening: number; readonly returnFocusTarget: Element | null };
  const load = async () => {
    await chunk.arrived;
    return {
      default: ({ opening, returnFocusTarget }: Props) => (
        <CommandDialogPopup
          aria-label="Command palette"
          data-command-palette="true"
          finalFocus={() => (returnFocusTarget instanceof HTMLElement ? returnFocusTarget : false)}
        >
          <input key={opening} aria-label="Search" />
        </CommandDialogPopup>
      ),
    };
  };
  function LazyDialog(props: Props) {
    // React.lazy caches even a resolved import. Give each host a fresh first opening.
    const [Dialog] = useState(() => lazy(load));
    return (
      <Suspense fallback={null}>
        <Dialog {...props} />
      </Suspense>
    );
  }
  return {
    ...(await importOriginal<typeof import("../lib/lazyWithPreload")>()),
    lazyWithPreload: () => Object.assign(LazyDialog, { preload: () => {} }),
  };
});

import { dismissCommandPalette, openCommandPalette } from "../commandPaletteBus";
import {
  registerConfirmDialogHost,
  requestConfirmDialog,
  respondToConfirmDialog,
} from "../confirmDialog";
import { CommandPalette } from "./CommandPaletteHost";
import { ComposerPendingUserInputPanel } from "./chat/ComposerPendingUserInputPanel";

vi.mock("./ChatMarkdown", () => ({ default: () => null }));
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

let root: Root;
let container: HTMLDivElement;
// Past the two focus frames, still before the delayed idle work.
const settle = () => act(() => vi.advanceTimersByTimeAsync(80));

beforeEach(async () => {
  navigate.mockClear();
  chunk = makeChunk();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(() =>
    root.render(
      <CommandPalette>
        <input aria-label="Composer" />
      </CommandPalette>,
    ),
  );
  document.querySelector<HTMLElement>("[aria-label=Composer]")!.focus();
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("opens Notes from the composer without turning on italics, leaving Ctrl+I to the editor", async () => {
  await act(() =>
    root.render(
      <CommandPalette>
        <ComposerPromptEditor
          editorRef={createRef<ComposerPromptEditorHandle>()}
          value="snacks"
          cursor={6}
          richTextEnabled
          contextRecords={new Map()}
          skills={[]}
          disabled={false}
          placeholder=""
          onChange={() => {}}
          onPaste={() => {}}
        />
      </CommandPalette>,
    ),
  );
  const field = container.querySelector<HTMLElement & { editor: import("@tiptap/core").Editor }>(
    ".tiptap",
  )!;
  await act(async () => void field.editor.commands.selectAll());
  const press = (shiftKey: boolean, repeat = false) =>
    act(async () => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: shiftKey ? "I" : "i",
          code: "KeyI",
          keyCode: 73,
          ctrlKey: true,
          shiftKey,
          repeat,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  await press(true);
  await press(true, true);
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "/notes" });
  expect(field.querySelector("em")).toBeNull();
  await press(false);
  expect(field.querySelector("em")?.textContent).toContain("snacks");
  expect(navigate).toHaveBeenCalledOnce();
});

it("opens Notes when Command-Shift-I is pressed on a child control inside the rich composer", async () => {
  await act(() =>
    root.render(
      <CommandPalette>
        <ComposerPromptEditor
          editorRef={createRef<ComposerPromptEditorHandle>()}
          value="- [ ] check task"
          cursor={16}
          richTextEnabled
          contextRecords={new Map()}
          skills={[]}
          disabled={false}
          placeholder=""
          onChange={() => {}}
          onPaste={() => {}}
        />
      </CommandPalette>,
    ),
  );
  const checkbox = container.querySelector<HTMLInputElement>('.tiptap input[type="checkbox"]')!;
  checkbox.focus();
  await act(async () => {
    checkbox.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "I",
        code: "KeyI",
        keyCode: 73,
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "/notes" });
});

it("keeps digits from answering a question while the palette loads and gives them back on close", async () => {
  const choose = vi.fn();
  await act(() =>
    root.render(
      <CommandPalette>
        <ComposerPendingUserInputPanel
          pendingUserInputs={[
            {
              requestId: RuntimeRequestId.make("loading"),
              createdAt: "2026-10-31T00:00:00.000Z",
              dismissible: false,
              responseCapability: "live",
              questions: [
                {
                  id: "ship",
                  header: "Release",
                  question: "When?",
                  options: [{ label: "Today", description: "Ship today" }],
                  multiSelect: true,
                },
              ],
            },
          ]}
          cwd={undefined}
          threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("chat") }}
          respondingRequestIds={[]}
          answers={{}}
          questionIndex={0}
          onToggleOption={choose}
          onAdvance={vi.fn()}
          onDismiss={vi.fn()}
        />
      </CommandPalette>,
    ),
  );
  const digit = () =>
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true }),
      );
    });
  await act(() => openCommandPalette());
  expect(document.querySelector("[data-command-palette]")).toBeNull();
  await digit();
  expect(choose).not.toHaveBeenCalled();
  await act(() => dismissCommandPalette());
  await digit();
  expect(choose).toHaveBeenCalledOnce();
});

it("can be left with Escape before its chunk arrives, and takes the keyboard once it does", async () => {
  await act(() => openCommandPalette());
  await settle();
  expect(document.querySelector("[data-command-palette]")).toBeNull();
  expect(container.querySelector("[inert]")).not.toBeNull();
  await act(() =>
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ),
  );
  await settle();
  expect(container.querySelector("[inert]")).toBeNull();

  await act(() => openCommandPalette());
  await settle();
  await act(async () => chunk.arrive());
  await settle();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Search");
});

it("keeps the keyboard while the app behind it is not inert yet", async () => {
  await act(async () => chunk.arrive());
  await act(() => openCommandPalette());
  await settle();
  expect(container.querySelector("[inert]")).toBeNull();
  container.querySelector<HTMLElement>("[aria-label=Composer]")!.focus();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Search");

  await act(() => vi.advanceTimersByTimeAsync(800));
  expect(container.querySelector("[inert]")).not.toBeNull();
  await act(() =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ),
  );
  await settle();
  expect(container.querySelector("[inert]")).toBeNull();
});

it("reopens during a fade with an empty search and the original focus target", async ({
  onTestFinished,
}) => {
  // jsdom has no animations, so the closed palette would be gone at once.
  const fading = { finished: new Promise(() => {}), pending: false, playState: "running" };
  Element.prototype.getAnimations = () => [fading as unknown as Animation];
  onTestFinished(() => {
    Reflect.deleteProperty(Element.prototype, "getAnimations");
  });
  await act(async () => chunk.arrive());
  const opener = document.activeElement;
  await act(() => openCommandPalette());
  await settle();
  const search = () => document.querySelector<HTMLInputElement>("[aria-label=Search]");
  search()!.value = "old words";
  await act(() => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await act(() => openCommandPalette());
  await settle();
  expect(search()?.value).toBe("");
  expect(document.activeElement).toBe(search());
  Reflect.deleteProperty(Element.prototype, "getAnimations");
  await act(() => {
    search()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
  expect(document.activeElement).toBe(opener);
});

it("requires a new Escape press to close the palette after leaving a search", async () => {
  await act(async () => chunk.arrive());
  await act(() => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true, cancelable: true }),
    );
  });
  await settle();
  const escape = (repeat: boolean) =>
    act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", repeat, bubbles: true, cancelable: true }),
      );
    });
  await escape(false);
  await settle();
  await escape(true);
  await settle();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Search");
  await escape(false);
  await settle();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Composer");
});

it("stays open while its shortcut is held", async () => {
  await act(async () => chunk.arrive());
  const press = (repeat: boolean) =>
    act(async () =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "k",
          ctrlKey: true,
          repeat,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  await press(false);
  await press(true);
  await settle();
  expect(document.querySelector("[data-command-palette]")).not.toBeNull();
});

it("waits until an open question is answered, which would lie above it", async ({
  onTestFinished,
}) => {
  await act(async () => chunk.arrive());
  onTestFinished(registerConfirmDialogHost());
  const answer = requestConfirmDialog("Close terminal?");
  const pressShortcut = () =>
    act(async () =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }),
      ),
    );
  await pressShortcut();
  await act(() => openCommandPalette());
  await settle();
  expect(document.querySelector("[data-command-palette]")).toBeNull();
  respondToConfirmDialog(false);
  expect(await answer).toBe(false);
  await pressShortcut();
  await settle();
  expect(document.querySelector("[data-command-palette]")).not.toBeNull();
});

it("releases the palette for a command that leaves the current page", async () => {
  await act(async () => chunk.arrive());
  await act(() => openCommandPalette());
  await settle();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Search");
  await act(() => dismissCommandPalette());
  await settle();
  expect(document.querySelector("[data-command-palette]")).toBeNull();
  expect(container.querySelector("[inert]")).toBeNull();
});
