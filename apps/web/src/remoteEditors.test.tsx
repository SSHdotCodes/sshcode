// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useRemoteCapableEditors } from "./remoteOpen";

function Editors() {
  return <p>{useRemoteCapableEditors().join(", ")}</p>;
}

it("shares one editor scan as the first chat opens and its controls change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let finish!: () => void;
  const scan = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const probeRemoteEditors = vi.fn(async () => {
    await scan;
    return ["cursor", "file-manager", "zed"];
  });
  vi.stubGlobal("desktopBridge", { probeRemoteEditors });
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (...controls: string[]) =>
    act(() => root.render(controls.map((key) => <Editors key={key} />)));
  const choices = () => Array.from(container.children, (control) => control.textContent);
  try {
    await render("menu", "shortcut");
    await render("shortcut", "picker");
    expect(choices()).toEqual(["vscode", "vscode"]);
    await act(async () => finish());
    expect(choices()).toEqual(["cursor, zed", "cursor, zed"]);
    await render("menu");
    expect(choices()).toEqual(["cursor, zed"]);
    expect(probeRemoteEditors).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
