// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { CommandDialog, CommandDialogPopup } from "../ui/command";
import { ProjectFilePicker } from "./ProjectFilePicker";

const mocks = vi.hoisted(() => ({
  found: null as unknown,
  answered: new Set<() => void>(),
  target: null as unknown,
  openFile: vi.fn(),
}));
vi.mock("~/hooks/useActiveProjectTarget", () => ({ useActiveProjectTarget: () => mocks.target }));
const subscribe = (listener: () => void) => {
  mocks.answered.add(listener);
  return () => mocks.answered.delete(listener);
};
vi.mock("./projectFilesQueryState", () => ({
  useProjectFilePickerQuery: () => useSyncExternalStore(subscribe, () => mocks.found),
}));
vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: { getState: () => ({ openFile: mocks.openFile }) },
}));

it("Enter opens the marked file when its row arrives only after the typing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.target = {
    environmentId: EnvironmentId.make("env"),
    cwd: "/shop",
    projectName: "shop",
    threadRef: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("chat") },
  };
  const found = (matchedQuery: string, isPending: boolean, ...paths: string[]) => {
    mocks.found = {
      entries: paths.map((path) => ({ path, kind: "file" })),
      error: null,
      isPending,
      matchedQuery,
    };
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const setOpen = vi.fn();
  try {
    found("", true);
    await act(async () =>
      root.render(
        <CommandDialog open>
          <CommandDialogPopup aria-label="File picker">
            <ProjectFilePicker setOpen={setOpen} />
          </CommandDialogPopup>
        </CommandDialog>,
      ),
    );
    const input = document.querySelector<HTMLInputElement>("input")!;
    const type = async (text: string) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        set.call(input, text);
        input.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
      });
    };
    await type("price");
    await act(async () => {
      found("price", false, "src/price.ts");
      for (const listener of mocks.answered) listener();
    });
    expect([...document.querySelectorAll('[role="option"]')].map((row) => row.textContent)).toEqual(
      ["price.tssrc/price.ts"],
    );
    await act(async () => {
      input.focus();
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(mocks.openFile).toHaveBeenCalledWith(expect.anything(), "src/price.ts");
    expect(setOpen).toHaveBeenCalledWith(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
