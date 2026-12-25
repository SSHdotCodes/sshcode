// @vitest-environment jsdom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { getAppModelOptionsForInstance } from "../../modelSelection";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
}));

it("opens Provider settings at the account and computer whose program needs the update", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("tower");
  const instanceId = ProviderInstanceId.make("codex_work");
  const work: ServerProvider = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Work",
    enabled: true,
    installed: true,
    version: "0.1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-24T00:00:00.000Z",
    models: [{ slug: "gpt-6", name: "GPT-6", isCustom: false, capabilities: null }],
    updateRequiredModels: [{ slug: "gpt-9-zebra", name: "GPT-9 Zebra", minVersion: "9.0.0" }],
    slashCommands: [],
    skills: [],
  };
  const entries = deriveProviderInstanceEntries([work]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={instanceId}
          model="gpt-6"
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={
            new Map(
              entries.map((entry) => [
                entry.instanceId,
                getAppModelOptionsForInstance(DEFAULT_UNIFIED_SETTINGS, entry),
              ]),
            )
          }
          onInstanceModelChange={() => {}}
          open
        />,
      ),
    );
    const search = document.querySelector<HTMLInputElement>('input[placeholder="Search models…"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        search,
        "zebra",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const link = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Provider settings",
    );
    expect(link).toBeDefined();
    act(() => link!.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/settings/providers",
      search: { environmentId, instanceId },
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
