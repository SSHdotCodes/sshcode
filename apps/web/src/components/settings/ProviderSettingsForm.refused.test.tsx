// @vitest-environment jsdom
import { ProviderDriverKind } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { providerClients } from "./providerDriverMeta";
import { ProviderSettingsForm } from "./ProviderSettingsForm";

it("does not save a compaction limit the server cannot read, which would turn the account off", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onChange = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ProviderSettingsForm
        definition={providerClients.get(ProviderDriverKind.make("claudeAgent"))!}
        value={{ autoCompactWindow: "400000" }}
        idPrefix="claude"
        variant="settings"
        onChange={onChange}
      />,
    ),
  );
  const input = container.querySelector<HTMLInputElement>("#claude-autoCompactWindow")!;
  const type = (text: string) =>
    act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
    });

  await type("200k");
  expect(onChange).not.toHaveBeenCalled();
  expect(container.querySelector("[role=alert]")!.textContent).toBe(
    "“200k” does not fit here and was not saved.",
  );

  // The description writes numbers this way.
  await type("300,000");
  expect(onChange).toHaveBeenLastCalledWith({ autoCompactWindow: "300000" });
  expect(container.querySelector("[role=alert]")).toBeNull();

  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
