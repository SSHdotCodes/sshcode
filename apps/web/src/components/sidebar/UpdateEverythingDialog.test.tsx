// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { UpdateEverythingDialog } from "./UpdateEverythingDialog";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // A fade that is still running, which is what keeps a closing dialog on screen.
  Element.prototype.getAnimations = () => [
    { finished: new Promise<Animation>(() => undefined) } as Animation,
  ];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(Element.prototype, "getAnimations");
  vi.unstubAllGlobals();
});

it("keeps saying what is updated while it closes, though the updates have begun", async () => {
  const tower = EnvironmentId.make("tower");
  const words = () => document.querySelector("[data-slot=alert-dialog-popup]")?.textContent;
  const shared = { onOpenChange: () => undefined, onConfirm: () => undefined, restarts: [] };
  await act(() =>
    root.render(
      <UpdateEverythingDialog
        {...shared}
        open
        summary="Update 1 server"
        lines={["Tower: server to 1.0.1"]}
        skipped={[]}
      />,
    ),
  );
  const asked = words();
  expect(asked).toContain("Update 1 server?Tower: server to 1.0.1");

  await act(() =>
    root.render(
      <UpdateEverythingDialog
        {...shared}
        open={false}
        summary="Update "
        lines={[]}
        skipped={[{ environmentId: tower, label: "Tower", reason: "already updating" }]}
      />,
    ),
  );
  expect(words()).toBe(asked);
});
