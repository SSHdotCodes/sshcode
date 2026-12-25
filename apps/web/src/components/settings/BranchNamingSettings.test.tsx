// @vitest-environment jsdom
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  computers: [] as Array<{ branchNamingMode: string; [key: string]: unknown }>,
  updateSettings: vi.fn(),
}));

vi.mock("./useScopedSettings", () => ({
  useScopedSettings: () => ({ ...DEFAULT_UNIFIED_SETTINGS, ...state.computers[0] }),
  useScopedSettingsMixed: ([key]: [string]) =>
    state.computers.some((computer) => computer[key] !== state.computers[0]![key]),
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    targets: state.computers.map((settings, index) => ({
      environmentId: `computer-${index}`,
      projectId: null,
      settings,
    })),
  }),
}));
vi.mock("./settingsLayout", () => ({
  SettingResetButton: () => null,
  SettingsRow: ({ children, control }: { children: ReactNode; control: ReactNode }) => (
    <div>
      {control}
      {children}
    </div>
  ),
}));

import { BranchNamingSettings } from "./BranchNamingSettings";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.updateSettings.mockReset();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<BranchNamingSettings />));

async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each([
  ["static", "Branch prefix", "branchNamePrefix"],
  ["custom", "Branch naming instructions", "branchNameInstructions"],
] as const)(
  "keeps what is typed in the %s field when another computer connects",
  async (branchNamingMode, label, key) => {
    const field = () =>
      container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
    state.computers = [{ branchNamingMode, [key]: "first" }];
    await render();
    await type(field(), "typed here");
    state.computers = [...state.computers, { branchNamingMode, [key]: "second" }];
    await render();
    expect(field().value).toBe("typed here");
    await act(async () => field().blur());
    expect(state.updateSettings).toHaveBeenCalledExactlyOnceWith({ [key]: "typed here" });

    // Clicking into the field and out of it afterwards writes nothing.
    state.updateSettings.mockClear();
    await act(async () => field().focus());
    await act(async () => field().blur());
    expect(state.updateSettings).not.toHaveBeenCalled();
  },
);
