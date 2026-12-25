// @vitest-environment jsdom
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { expect, it } from "vite-plus/test";

import { SettingsBreadcrumb } from "./SettingsBreadcrumb";

it("a screen reader finds the settings page it is on by its heading", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const headings = (pathname: string) => {
    flushSync(() => root.render(<SettingsBreadcrumb pathname={pathname} />));
    return [...container.querySelectorAll("h1")].map((heading) => heading.textContent);
  };
  expect(headings("/settings/storage")).toEqual(["Storage"]);
  expect(headings("/settings")).toEqual(["Settings"]);
  root.unmount();
});
