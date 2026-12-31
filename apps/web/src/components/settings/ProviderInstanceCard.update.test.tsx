// @vitest-environment jsdom
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ProviderInstanceCard } from "./ProviderInstanceCard";

const privacy = vi.hoisted(() => vi.fn(() => false));
vi.mock("~/hooks/usePrivacyMode", async () => ({
  ...(await import("~/test/namesShown")),
  usePrivacyMode: privacy,
}));

it("reveals the chosen account in a long provider list without moving the page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const page = document.createElement("div");
  const list = page.appendChild(document.createElement("div"));
  list.dataset.slot = "scroll-area-viewport";
  const root = createRoot(list);
  const driver = ProviderDriverKind.make("codex");
  const show = (selected: boolean) =>
    act(() =>
      root.render(
        <ProviderInstanceCard
          instanceId={ProviderInstanceId.make("reviews")}
          instance={{ driver, displayName: "Reviews" }}
          driverOption={undefined}
          liveProvider={undefined}
          mode="list"
          selected={selected}
          onUpdate={vi.fn()}
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onHiddenModelsChange={vi.fn()}
          onFavoriteModelsChange={vi.fn()}
          onToggleFavorite={vi.fn()}
          onModelOrderChange={vi.fn()}
        />,
      ),
    );
  try {
    await show(false);
    const row = list.firstElementChild!;
    page.scrollTop = 50;
    list.getBoundingClientRect = () => new DOMRect(0, 100, 260, 300);
    row.getBoundingClientRect = () => new DOMRect(0, 900 - list.scrollTop, 260, 60);
    await show(true);
    expect(row.getBoundingClientRect().bottom).toBeLessThanOrEqual(400);
    expect(row.getBoundingClientRect().top).toBeGreaterThanOrEqual(100);
    expect(page.scrollTop).toBe(50);
    list.scrollTop = 0;
    await show(true);
    expect(list.scrollTop).toBe(0);

    // A click on an account cut off at an edge: the pointer must still be on it for a second one.
    for (const [cutAt, pointerY] of [
      [540, 390],
      [820, 110],
    ] as const) {
      await show(false);
      list.scrollTop = cutAt;
      const before = row.getBoundingClientRect();
      expect(before.top < pointerY && before.bottom > pointerY).toBe(true);
      await show(true);
      const after = row.getBoundingClientRect();
      expect([after.top >= 100, after.bottom <= 400]).toEqual([true, true]);
      expect(after.top < pointerY && after.bottom > pointerY).toBe(true);
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the keyboard on an account in the list when its state changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const instanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const show = (status: ServerProvider["status"], message?: string) =>
    act(() =>
      root.render(
        <ProviderInstanceCard
          instanceId={instanceId}
          instance={{ driver }}
          driverOption={undefined}
          liveProvider={{
            instanceId,
            driver,
            enabled: true,
            installed: true,
            version: null,
            status,
            ...(message ? { message } : {}),
            auth: { status: "unknown" },
            checkedAt: "2026-08-28T12:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          }}
          mode="list"
          onSelect={vi.fn()}
          onUpdate={vi.fn()}
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onHiddenModelsChange={vi.fn()}
          onFavoriteModelsChange={vi.fn()}
          onToggleFavorite={vi.fn()}
          onModelOrderChange={vi.fn()}
        />,
      ),
    );
  try {
    await show("ready");
    const select = host.querySelector<HTMLButtonElement>('button[aria-label^="Select "]')!;
    select.focus();
    await show("error", "Codex stopped while it was starting.");
    expect(host.textContent).toContain("Codex stopped while it was starting.");
    expect(document.activeElement).toBe(select);
    await show("ready");
    expect(document.activeElement).toBe(select);
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("shows a failed installer's explanation without a version advisory and removes it on retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const instanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const provider: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "unknown" },
    checkedAt: "2026-08-28T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    updateState: {
      status: "failed",
      startedAt: null,
      finishedAt: null,
      message: "The update stopped.",
      output: "No space left on device\nAPI_KEY=private-test-value",
    },
  };
  const show = (isUpdating = false, readOnly = false) =>
    act(() =>
      root.render(
        <ProviderInstanceCard
          instanceId={instanceId}
          instance={{ driver, displayName: "Frost Account" }}
          driverOption={undefined}
          liveProvider={provider}
          mode="editor"
          isUpdating={isUpdating}
          readOnly={readOnly}
          onUpdate={vi.fn()}
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onHiddenModelsChange={vi.fn()}
          onFavoriteModelsChange={vi.fn()}
          onToggleFavorite={vi.fn()}
          onModelOrderChange={vi.fn()}
        />,
      ),
    );
  try {
    await show();
    expect(host.textContent).toContain("Frost Account");
    expect(host.textContent).toContain("No space left on device");
    expect(host.textContent).not.toContain("private-test-value");
    await show(true);
    expect(host.textContent).not.toContain("No space left");
    await show(false, true);
    expect(host.textContent).not.toContain("No space left");
    privacy.mockReturnValue(true);
    await show();
    expect(host.innerHTML).not.toContain("Frost Account");
    expect(host.textContent).toMatch(/Account [a-z0-9]{7}/);
    expect(host.textContent).not.toContain("No space left");
  } finally {
    privacy.mockReturnValue(false);
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
