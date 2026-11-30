// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { CompactBrandTitle, renderCompactBrandTitle } from "./CompactBrandTitle";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", isPad: false },
  View: (props: { children?: React.ReactNode }) => <div>{props.children}</div>,
  Text: (props: {
    children?: React.ReactNode;
    maxFontSizeMultiplier?: number;
    numberOfLines?: number;
  }) => (
    <span
      data-max-font-scale={props.maxFontSizeMultiplier}
      data-number-of-lines={props.numberOfLines}
    >
      {props.children}
    </span>
  ),
}));
vi.mock("../native/NativeWorkspaceColumns", () => ({
  NATIVE_WORKSPACE_COLUMNS_SUPPORTED: false,
}));
vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1 }),
}));

it("caps header font scaling and keeps SSHCode on one line at large text sizes", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    for (const element of [<CompactBrandTitle key="direct" />, renderCompactBrandTitle()]) {
      act(() => root.render(element));
      const label = host.querySelector("span");
      expect(label?.textContent).toBe("SSHCode");
      expect(Number(label?.getAttribute("data-max-font-scale"))).toBe(1.4);
      expect(Number(label?.getAttribute("data-number-of-lines"))).toBe(1);
    }
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
