// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const update = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useSettings", () => ({ useUpdateEnvironmentSettings: () => update }));

import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";

it("gives two hubs typed without https:// their own entries", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <AddUsageLimitSourceDialog
        open
        onOpenChange={vi.fn()}
        environmentId={EnvironmentId.make("computer")}
        environmentLabel="Computer"
      />,
    ),
  );
  const type = (id: string, value: string) =>
    act(async () => {
      const field = document.getElementById(id) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  for (const url of ["one.example:8318", "two.example:8318"]) {
    await type("usage-source-url", url);
    await type("usage-source-key", "made-up");
    await act(async () =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === "Add hub")!
        .click(),
    );
  }
  const ids = update.mock.calls.map(([patch]) => Object.keys(patch.usageLimitSources)[0]);
  expect(ids).toEqual(["cliproxy-one.example-8318", "cliproxy-two.example-8318"]);
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
