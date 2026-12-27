// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "../../hooks/useSettings";
import { ChatRowDetailsSettingRow } from "./SettingsPanels";

let disk: ClientSettings;
vi.mock("~/localApi", async (original) => ({
  ...(await original<typeof import("~/localApi")>()),
  ensureLocalApi: () => ({
    persistence: {
      getClientSettings: async () => disk,
      setClientSettings: async (settings: ClientSettings) => {
        disk = settings;
      },
    },
  }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsRow: ({ children }: { children: ReactNode }) => children,
  SettingResetButton: () => null,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  __resetClientSettingsPersistenceForTests();
});

it("changes one row detail before hearing about a different choice in another window", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ChatRowDetailsSettingRow />));
    const preview = [...container.querySelectorAll("label")].find(
      (label) => label.textContent === "Chat previews",
    )!;
    disk = { ...DEFAULT_CLIENT_SETTINGS, hiddenChatRowDetails: ["picture", "future"] };
    await act(async () => preview.click());
    expect(disk.hiddenChatRowDetails).toEqual(["picture", "preview", "future"]);
    expect(getClientSettings().hiddenChatRowDetails).toEqual(disk.hiddenChatRowDetails);
    await act(async () => preview.click());
    expect(disk.hiddenChatRowDetails).toEqual(["picture", "future"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
