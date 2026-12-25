// @vitest-environment jsdom
import type { ServerProvider } from "@t3tools/contracts";
import type { ModelPicks } from "@t3tools/shared/modelPicks";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const update = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useSettings", () => ({ useUpdatePrimarySettings: () => update }));
vi.mock("../chat/ProviderInstanceIcon", () => ({ ProviderInstanceIcon: () => null }));

import { UsagePlans } from "./UsagePlans";

afterEach(() => vi.unstubAllGlobals());

const provider = {
  instanceId: "codex",
  driver: "codex",
  displayName: "Work",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: [],
} as unknown as ServerProvider;
const picks = {
  plans: [{ instanceId: "codex", label: "Work", usedUsd: 0, hasLimits: false }],
} as unknown as ModelPicks;

it("forgets a price typed before Cancel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const field = () =>
    document.querySelector<HTMLInputElement>("input[aria-label='Monthly price of Work']")!;
  const click = (name: string) =>
    act(async () =>
      [...document.querySelectorAll<HTMLElement>("button")]
        .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === name)!
        .click(),
    );
  try {
    await act(async () =>
      root.render(<UsagePlans picks={picks} providers={[provider]} prices={{ codex: 20 }} />),
    );
    await click("Edit what your plans cost");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field(),
        "999",
      );
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Cancel");
    await click("Edit what your plans cost");
    expect(field().value).toBe("20");
    await click("Save");
    expect(update).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("changes the one price of an account that has another name on a second computer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const signedIn = (instanceId: string) =>
    ({
      ...provider,
      instanceId,
      auth: { status: "authenticated", email: "one@example.com" },
    }) as unknown as ServerProvider;
  try {
    await act(async () =>
      root.render(
        <UsagePlans
          picks={picks}
          providers={[signedIn("codex"), signedIn("codex_two")]}
          prices={{ codex_two: 80 }}
        />,
      ),
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>("button[aria-label='Edit what your plans cost']")!
        .click(),
    );
    const fields = document.querySelectorAll<HTMLInputElement>(
      "input[aria-label='Monthly price of Work']",
    );
    expect([...fields].map((field) => field.value)).toEqual(["80"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        fields[0],
        "",
      );
      fields[0]!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>("button")]
        .find((button) => button.textContent === "Save")!
        .click(),
    );
    expect(update).toHaveBeenCalledWith({ usagePlanPrices: { codex: null, codex_two: null } });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
