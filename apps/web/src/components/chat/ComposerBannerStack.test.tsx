import { cloneElement, type ReactElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";

vi.mock("../ui/popover", () => ({
  Popover: "popover",
  PopoverTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, {}, children),
  PopoverPopup: "popup",
}));
vi.mock("../ui/button", () => ({ Button: "button" }));
vi.mock("../ui/scroll-area", () => ({ ScrollArea: "div" }));

let renderer: ReactTestRenderer;
afterEach(async () => {
  if (renderer) await act(() => renderer.unmount());
  vi.unstubAllGlobals();
});

it("only offers notice details when the description cannot fit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resize = () => {};
  let mutate = () => {};
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(callback: () => void) {
        mutate = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: (entries: { target: unknown }[]) => void) {}
      observe(target: unknown) {
        resize = () => this.callback([{ target }]);
      }
      disconnect() {}
    },
  );
  let position = "static";
  vi.stubGlobal("getComputedStyle", (element: unknown) => ({
    position,
    overflowX: element === stopButton ? "visible" : "hidden",
  }));
  let availableWidth = 200;
  const nested = { clientWidth: 100, scrollWidth: 80 };
  // A monitor's stop button, its icon a pixel wider than it: nothing is clipped.
  const stopButton = { clientWidth: 14, scrollWidth: 15 };
  const text = {
    querySelectorAll: () => [nested, stopButton],
    get clientWidth() {
      return (
        availableWidth -
        (renderer?.root.findAllByProps({ "aria-label": "Show notice details" }).length ? 28 : 0)
      );
    },
    scrollWidth: 80,
  };
  await act(() => {
    renderer = create(
      <ComposerBannerStack
        items={[
          {
            id: "usage",
            variant: "info",
            icon: null,
            title: "Usage limits",
            description: "OpenCode",
          },
        ]}
      />,
      {
        createNodeMock: (element) =>
          element.type === "span" ? text : element.type === "button" ? { offsetWidth: 24 } : null,
      },
    );
  });
  const details = () => renderer.root.findAllByProps({ "aria-label": "Show notice details" });
  expect(details()).toHaveLength(0);
  text.scrollWidth = 300;
  await act(() => resize());
  expect(details()).toHaveLength(1);
  // It fits without the icon: the icon must not keep its own overflow alive.
  availableWidth = 308;
  await act(() => resize());
  expect(details()).toHaveLength(0);
  text.scrollWidth = 80;
  await act(() => resize());
  expect(details()).toHaveLength(0);
  nested.scrollWidth = 500;
  await act(() => mutate());
  expect(details()).toHaveLength(1);
  nested.scrollWidth = 80;
  await act(() => mutate());
  expect(details()).toHaveLength(0);
  position = "absolute";
  await act(() => resize());
  expect(details()).toHaveLength(1);
  position = "static";
  await act(() => resize());
  expect(details()).toHaveLength(0);
});

it("interrupts a screen reader for a problem only, and leaves ongoing work to be walked to", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const notice = (title: string, item: Partial<ComposerBannerStackItem>) => ({
    id: title,
    variant: "default" as const,
    icon: null,
    title,
    ...item,
  });
  await act(() => {
    renderer = create(
      <ComposerBannerStack
        items={[
          notice("6 subagents running", { priority: "activity" }),
          notice("Reconnecting", { priority: "urgent" }),
          notice("Usage limit reached", { variant: "warning", priority: "urgent" }),
          notice("Could not send feedback", { variant: "error" }),
        ]}
      />,
    );
  });
  const spoken = (role: string) =>
    renderer.root
      .findAll((node) => node.type === "div" && node.props.role === role)
      .map(
        (node) =>
          node.findAll(
            (inner) => inner.type === "span" && typeof inner.props.children === "string",
          )[0]?.props.children,
      );
  expect(spoken("alert")).toEqual(["Usage limit reached", "Could not send feedback"]);
  expect(spoken("status")).toEqual(["Reconnecting"]);
});
