// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ThreadDetailsSection } from "./ThreadDetailsSection";

it("announces the current chat's subagents while the previous chat stays mounted", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <>
          <div hidden>
            <ThreadDetailsSection
              headingId="thread-details-lineage-heading"
              title="Subagents · 5 running"
            />
          </div>
          <ThreadDetailsSection headingId="thread-details-lineage-heading" title="Related chats" />
        </>,
      );
    });
    const current = container.querySelector(":scope > section")!;
    const name =
      current.getAttribute("aria-label") ??
      document.getElementById(current.getAttribute("aria-labelledby") ?? "")?.textContent;
    expect(name).toBe("Related chats");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
