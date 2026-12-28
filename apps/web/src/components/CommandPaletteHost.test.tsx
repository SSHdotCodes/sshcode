// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => () => {},
  useParams: () => null,
}));
vi.mock("../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_RESOLVED_KEYBINDINGS } = await import("@t3tools/shared/keybindings");
  return { primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) };
});
/** The palette's own chunk, which arrives when the test says so. */
const chunk = vi.hoisted(() => {
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  return { arrived, arrive };
});
vi.mock("../lib/lazyWithPreload", async () => {
  const { lazy, Suspense } = await import("react");
  const { CommandDialogPopup } = await import("./ui/command");
  type Props = { readonly opening: number; readonly returnFocusTarget: Element | null };
  const Dialog = lazy(async () => {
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
  });
  return {
    lazyWithPreload: () =>
      Object.assign(
        (props: Props) => (
          <Suspense fallback={null}>
            <Dialog {...props} />
          </Suspense>
        ),
        { preload: () => {} },
      ),
  };
});

import { dismissCommandPalette, openCommandPalette } from "../commandPaletteBus";
import {
  registerConfirmDialogHost,
  requestConfirmDialog,
  respondToConfirmDialog,
} from "../confirmDialog";
import { CommandPalette } from "./CommandPaletteHost";

let root: Root;
let container: HTMLDivElement;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 80)));

beforeEach(async () => {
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

  await act(() => new Promise((resolve) => setTimeout(resolve, 800)));
  expect(container.querySelector("[inert]")).not.toBeNull();
  await act(() =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ),
  );
  await settle();
  expect(container.querySelector("[inert]")).toBeNull();
});

it("reopens during a fade with an empty search and the original focus target", async () => {
  // jsdom has no animations, so the closed palette would be gone at once.
  const fading = { finished: new Promise(() => {}), pending: false, playState: "running" };
  Element.prototype.getAnimations = () => [fading as unknown as Animation];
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

it("waits until an open question is answered, which would lie above it", async () => {
  await act(async () => chunk.arrive());
  const unregister = registerConfirmDialogHost();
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
  unregister();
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
