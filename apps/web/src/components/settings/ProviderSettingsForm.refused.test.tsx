// @vitest-environment jsdom
import { ProviderDriverKind } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { providerClients } from "./providerDriverMeta";
import { ProviderSettingsForm } from "./ProviderSettingsForm";
import { RefusedSettings } from "./refusedSettings";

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

it("keeps an unconfirmed folder until seen saved and ignores an older failed save", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const field = () => container.querySelector<HTMLInputElement>("#codex-homePath")!;
  const onChange = vi.fn().mockResolvedValue(false);
  const show = (homePath: string) =>
    act(async () =>
      root.render(
        <RefusedSettings>
          <ProviderSettingsForm
            definition={providerClients.get(ProviderDriverKind.make("codex"))!}
            value={{ homePath }}
            idPrefix="codex"
            variant="settings"
            onChange={onChange}
          />
        </RefusedSettings>,
      ),
    );
  const edit = (path: string) =>
    act(async () => {
      field().focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field(),
        path,
      );
      field().dispatchEvent(new Event("input", { bubbles: true }));
      field().blur();
    });
  try {
    await show("/old");
    await edit("/new");
    expect(field().value).toBe("/new");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).not.toContain("Enter a full path");
    await show("/new");
    expect(field().hasAttribute("aria-invalid")).toBe(false);
    await show("/remote");
    expect(field().value).toBe("/remote");
    let finish!: (saved: boolean) => void;
    const first = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    onChange.mockReturnValueOnce(first);
    await edit("/first");
    await act(async () => root.render(<RefusedSettings>{null}</RefusedSettings>));
    await show("/remote");
    await edit("/last");
    await act(async () => finish(false));
    expect(field().value).toBe("/last");
    expect(onChange).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("says that a kept text is not saved and can save it again unchanged", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const onChange = vi.fn().mockResolvedValue(false);
  const field = () => container.querySelector<HTMLInputElement>("#codex-homePath")!;
  try {
    await act(async () =>
      root.render(
        <ProviderSettingsForm
          definition={providerClients.get(ProviderDriverKind.make("codex"))!}
          value={{ homePath: "/old" }}
          idPrefix="codex"
          variant="settings"
          onChange={onChange}
        />,
      ),
    );
    await act(async () => {
      field().focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field(),
        "/new",
      );
      field().dispatchEvent(new Event("input", { bubbles: true }));
      field().blur();
    });
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Not confirmed");
    const again = () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Save again");
    await act(async () => again()!.click());
    expect(onChange.mock.calls).toEqual([[{ homePath: "/new" }], [{ homePath: "/new" }]]);
    expect(field().value).toBe("/new");
    onChange.mockResolvedValue(true);
    await act(async () => again()!.click());
    expect(container.querySelector("[role=alert]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
