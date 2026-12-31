// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const settingsMock = vi.hoisted(() => ({
  settings: null as { remoteLinks?: boolean } | null,
  update: vi.fn<(patch: unknown) => Promise<void>>(async () => undefined),
}));

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentServerSettings: () => settingsMock.settings,
  useUpdateEnvironmentSettings: () => settingsMock.update,
  usePrimarySettingsAvailable: () => true,
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE: "",
}));

import { RemoteLinksSwitchSetting } from "./RemoteLinksSwitchSetting";

const environmentId = EnvironmentId.make("dialer-only");
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  settingsMock.settings = { remoteLinks: false };
  settingsMock.update.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows the switch without guest sharing, renders a single control, and toggles remoteLinks", () => {
  act(() => root.render(<RemoteLinksSwitchSetting environmentId={environmentId} />));
  expect(container.textContent).toContain("Link chats with other computers");
  expect(container.textContent).toContain(
    "Lets a chat here join a chat on another computer by invite. Off until you turn it on.",
  );
  const toggles = container.querySelectorAll<HTMLElement>(
    '[data-slot="switch"][aria-label="Link chats with other computers"]',
  );
  expect(toggles).toHaveLength(1);
  expect(toggles[0]!.getAttribute("aria-checked")).toBe("false");

  act(() => toggles[0]!.click());
  expect(settingsMock.update).toHaveBeenCalledExactlyOnceWith({ remoteLinks: true });

  settingsMock.settings = { remoteLinks: true };
  settingsMock.update.mockClear();
  act(() => root.render(<RemoteLinksSwitchSetting environmentId={environmentId} />));
  const onToggle = container.querySelector<HTMLElement>(
    '[data-slot="switch"][aria-label="Link chats with other computers"]',
  )!;
  expect(onToggle.getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).not.toContain("Off until");
  act(() => onToggle.click());
  expect(settingsMock.update).toHaveBeenCalledExactlyOnceWith({ remoteLinks: false });
});

it("renders nothing for a server that does not report remoteLinks", () => {
  settingsMock.settings = {};
  act(() => root.render(<RemoteLinksSwitchSetting environmentId={environmentId} />));
  expect(container.textContent).not.toContain("Link chats with other computers");
  expect(container.querySelector('[data-slot="switch"]')).toBeNull();
});
