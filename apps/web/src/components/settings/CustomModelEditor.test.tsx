// @vitest-environment jsdom
import { ProviderInstanceId } from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { CustomModelEditor } from "./CustomModelEditor";

const model = (first: string, second: string): CustomModelDefinition => ({
  slug: "oak",
  name: "Oak",
  capabilities: {
    optionDescriptors: [
      { id: "fast", label: first, type: "boolean" },
      { id: "reasoning", label: second, type: "boolean" },
    ],
  },
});

it.each([
  { other: "a different option", latest: model("Fast", "Thinking"), conflict: false },
  { other: "the same option", latest: model("Turbo", "Reasoning"), conflict: true },
])("merges or warns when another window edits $other", async ({ latest, conflict }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const save = vi.fn();
  const show = (entry: CustomModelDefinition) =>
    act(async () =>
      root.render(
        <CustomModelEditor
          instanceId={ProviderInstanceId.make("test")}
          driverKind={null}
          entry={entry}
          builtInModels={[]}
          onSave={save}
          onCancel={vi.fn()}
        />,
      ),
    );
  const submit = () =>
    act(async () => {
      [...host.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click();
    });
  try {
    await show(model("Fast", "Reasoning"));
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Option label"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "Speed",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await show(latest);
    await submit();
    if (conflict) {
      expect(save).not.toHaveBeenCalled();
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("changed");
      expect(field.value).toBe("Speed");
    } else {
      expect(save).toHaveBeenCalledWith(model("Speed", "Thinking"));
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
