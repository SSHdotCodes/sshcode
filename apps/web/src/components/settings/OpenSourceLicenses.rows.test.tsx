// @vitest-environment jsdom
import { act, Profiler, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { OpenSourceLicensesPanel } from "./OpenSourceLicenses";

vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: (props: { children?: ReactNode }) => props.children,
  SettingsSection: (props: { children?: ReactNode }) => props.children,
}));

it("shows cached notices on return and opens just the selected one", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const entries = ["one", "two", "three"].map((name) => ({
    kind: "package",
    name,
    bundles: ["web"],
    license: "MIT",
    noticeText: "License for " + name,
    sourceUrl: null,
    version: "1.0",
  }));
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ schemaVersion: 1, entries })));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OpenSourceLicensesPanel />));
    expect(container.querySelectorAll("article")).toHaveLength(3);
    await act(() => root.render(null));
    const paints: Array<string | null> = [];
    await act(async () => {
      root.render(
        <Profiler id="notices" onRender={() => paints.push(container.textContent)}>
          <OpenSourceLicensesPanel />
        </Profiler>,
      );
    });
    expect(paints[0]).toContain("three");
    const [first, second] = container.querySelectorAll<HTMLButtonElement>("article button");
    const toggle = async (button: HTMLButtonElement) => {
      button.focus();
      await act(async () => button.click());
      expect(document.activeElement).toBe(button);
    };
    await toggle(first!);
    expect(container.querySelector("pre")?.textContent).toBe("License for one");
    await toggle(second!);
    expect(container.querySelectorAll("pre")).toHaveLength(1);
    expect(container.querySelector("pre")?.textContent).toBe("License for two");
    expect(
      document
        .getElementById(second!.getAttribute("aria-controls")!)
        ?.contains(container.querySelector("pre")),
    ).toBe(true);
    await toggle(second!);
    expect(container.querySelector("pre")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
