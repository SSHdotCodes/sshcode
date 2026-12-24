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
  return { primaryServerKeybindingsAtom: Atom.make([]) };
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
  const Dialog = lazy(async () => {
    await chunk.arrived;
    return {
      default: () => (
        <CommandDialogPopup data-command-palette="true">
          <input aria-label="Search" />
        </CommandDialogPopup>
      ),
    };
  });
  return {
    lazyWithPreload: () =>
      Object.assign(
        () => (
          <Suspense fallback={null}>
            <Dialog />
          </Suspense>
        ),
        { preload: () => {} },
      ),
  };
});

import { openCommandPalette } from "../commandPaletteBus";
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
