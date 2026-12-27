// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { PreviewUnreachable } from "./PreviewUnreachable";

it("keeps error details available but waits for control to retry a failed page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const retry = vi.fn();
  const show = (watching: boolean) =>
    act(() =>
      root.render(
        <PreviewUnreachable
          url="https://example.com/"
          code={-324}
          description="ERR_EMPTY_RESPONSE"
          reloadDisabled={watching}
          onReload={retry}
        />,
      ),
    );
  const click = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === label)!.click(),
    );
  try {
    await show(true);
    await click("Details");
    expect(container.textContent).toContain("Checking your connection");
    await click("Reload");
    expect(retry).not.toHaveBeenCalled();
    await show(false);
    await click("Reload");
    expect(retry).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("explains why a form result needs a manual reload after restart", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const reload = vi.fn();
  try {
    await act(() =>
      root.render(
        <PreviewUnreachable
          url="https://shop.test/receipt"
          code={0}
          description="Reload this page yourself. Your form will not be sent again."
          reloadDisabled={false}
          onReload={reload}
        />,
      ),
    );
    expect(container.querySelector("h1")?.textContent).toMatch(/reload/i);
    expect(container.textContent).toMatch(/form/i);
    expect(container.textContent).not.toMatch(/reached|Details/);
    await act(() => container.querySelector("button")!.click());
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
