// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { AnchoredToastProvider } from "../ui/toast";
import { MessageCopyButton } from "./MessageCopyButton";
import { ProposedPlanCard } from "./ProposedPlanCard";

vi.mock("@tanstack/react-router", () => ({ useParams: () => null }));
vi.mock("../ChatMarkdown", () => ({ default: () => null }));
vi.mock("~/state/session", () => ({
  environmentSession: {},
  useEnvironmentScope: () => false,
}));
vi.mock("~/state/projects", () => ({ projectEnvironment: {} }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

let host: HTMLDivElement;
let root: Root;
const writeText = vi.fn(async (_text: string) => {});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  writeText.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("can tab away and back to Copy during confirmation without copying twice", async () => {
  // A slow machine must not outlast the confirmation between the two clicks.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () =>
    root.render(
      <AnchoredToastProvider>
        <MessageCopyButton text="A draft" />
        <input />
      </AnchoredToastProvider>,
    ),
  );
  const copy = host.querySelector("button")!;
  await act(async () => {
    copy.focus();
    copy.click();
  });
  expect(writeText).toHaveBeenCalledWith("A draft");
  await act(async () => {
    host.querySelector("input")!.focus();
    copy.focus();
    copy.click();
  });
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(document.activeElement === copy).toBe(true);
});

it("confirms a plan copy once outside the menu that just closed", async () => {
  await act(async () =>
    root.render(
      <AnchoredToastProvider>
        <ProposedPlanCard
          environmentId={EnvironmentId.make("test")}
          planMarkdown="# A draft\n\nReview it."
          cwd={undefined}
          workspaceRoot={undefined}
          entryId="plan"
          expandedEntries={new Set()}
          onToggle={vi.fn()}
        />
      </AnchoredToastProvider>,
    ),
  );
  const menu = host.querySelector<HTMLButtonElement>('[aria-label="Plan actions"]')!;
  await act(async () => {
    menu.focus();
    menu.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
  });
  const copy = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  expect(copy.textContent).toContain("Copy to clipboard");
  await act(async () => copy.click());
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText.mock.calls[0]![0]).toContain("Review it.");
  expect(
    Array.from(document.querySelectorAll('[data-slot="toast-title"]'), (item) => item.textContent),
  ).toEqual(["Copied!"]);
});
