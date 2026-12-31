// @vitest-environment jsdom
import { ProviderDriverKind } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { providerClients } from "./providerDriverMeta";
import { ProviderSettingsForm } from "./ProviderSettingsForm";

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
});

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
    "Not saved. This does not fit here.",
  );
  // It stays to be corrected.
  expect(input.value).toBe("200k");

  // The description writes numbers this way.
  await type("300,000");
  expect(onChange).toHaveBeenLastCalledWith({ autoCompactWindow: "300000" });
  expect(container.querySelector("[role=alert]")).toBeNull();

  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("takes only a full path for an account's own folder", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onChange = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ProviderSettingsForm
        definition={providerClients.get(ProviderDriverKind.make("codex"))!}
        value={{}}
        idPrefix="codex"
        variant="settings"
        onChange={onChange}
      />,
    ),
  );
  const input = container.querySelector<HTMLInputElement>("#codex-homePath")!;
  const type = (text: string) =>
    act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
    });

  await type(".codex-work");
  expect(onChange).not.toHaveBeenCalled();
  expect(container.querySelector("[role=alert]")!.textContent).toBe(
    "Not saved. Enter a full path, such as ~/.codex.",
  );

  await type("~/.codex-work");
  expect(onChange).toHaveBeenLastCalledWith({ homePath: "~/.codex-work" });
  expect(container.querySelector("[role=alert]")).toBeNull();

  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps refused text with the field that refused it across computer switches", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let refused = 0;
  const input = () => container.querySelector<HTMLInputElement>('[id$="-homePath"]')!;
  const show = (id: string) =>
    act(async () =>
      root.render(
        <ProviderSettingsForm
          definition={providerClients.get(ProviderDriverKind.make("codex"))!}
          value={{ homePath: "/" + id }}
          idPrefix={id}
          variant="settings"
          onChange={vi.fn()}
          onRefusedCountChange={(delta) => {
            refused += delta;
          }}
        />,
      ),
    );
  try {
    await show("first");
    await act(async () => {
      input().focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input(),
        "relative",
      );
      input().dispatchEvent(new Event("input", { bubbles: true }));
      input().blur();
    });
    expect(refused).toBe(1);
    await show("second");
    expect(input().value).toBe("/second");
    expect(refused).toBe(0);
    await show("first");
    expect(input().value).toBe("relative");
    expect(refused).toBe(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("never submits a stand-in for a saved account folder", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onChange = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
    await act(async () =>
      root.render(
        <ProviderSettingsForm
          definition={providerClients.get(ProviderDriverKind.make("codex"))!}
          value={{ homePath: "/tmp/example-account" }}
          idPrefix="codex"
          variant="settings"
          onChange={onChange}
        />,
      ),
    );
    const folder = container.querySelector<HTMLInputElement>("#codex-homePath")!;
    expect(folder.value).toMatch(/^Folder /);
    await act(async () => {
      folder.focus();
      folder.blur();
    });
    expect(onChange).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
