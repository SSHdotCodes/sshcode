// @vitest-environment jsdom
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockTitle = vi.hoisted(() => ({ value: "Donaudampfschifffahrtsgesellschaftskapitän" }));

vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ title: mockTitle.value }),
}));
vi.mock("../../hooks/usePrivacyMode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, value: string) => value,
}));
vi.mock("./useWorkspaceControlsWidth", () => ({
  useWorkspaceControlsRoom: () => "calc(175px + 0.5rem)",
}));

import { CollapsedSplitHeaderControl } from "./SplitChatSurface";

describe("CollapsedSplitHeaderControl", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("keeps its button constrained inside its header slot while preserving the full accessible label", () => {
    const onShowOther = vi.fn();
    const otherRef = scopeThreadRef(EnvironmentId.make("mac"), ThreadId.make("chat-2"));

    act(() => {
      root.render(
        <CollapsedSplitHeaderControl
          otherRef={otherRef}
          overlap="window"
          onShowOther={onShowOther}
        />,
      );
    });

    const wrapper = host.querySelector<HTMLElement>("[data-split-collapsed-control]");
    const button = wrapper?.querySelector<HTMLButtonElement>("button");
    const labelSpan = button?.querySelector("span");
    expect(wrapper).not.toBeNull();
    expect(button).not.toBeNull();
    expect(wrapper?.style.marginRight).toBe("calc(175px + 0.5rem)");
    // Wrapper caps width relative to the header and button stays within it instead of overflowing.
    expect(wrapper?.className).toContain("max-w-[min(12rem,30%)]");
    expect(button?.className).toContain("min-w-0");
    expect(button?.className).toContain("max-w-full");
    expect(labelSpan?.className).toContain("max-sm:sr-only");
    expect(button?.textContent).toBe(`Show “${mockTitle.value}”`);

    act(() => {
      button?.click();
    });
    expect(onShowOther).toHaveBeenCalledOnce();
  });
});
