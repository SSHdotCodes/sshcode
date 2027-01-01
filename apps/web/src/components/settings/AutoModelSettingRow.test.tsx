// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AutoModelReportRow } from "./AutoModelSettingRow";

vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({ target: { environmentId: "test" } }),
}));
vi.mock("../../state/environments", () => ({
  useEnvironment: () => ({
    serverConfig: { environment: { capabilities: { autoModelRouting: true } } },
  }),
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { autoModelReport: ({ input }: { input: { since: string } }) => input },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: ({ since }: { since: string }) => ({
    data: {
      picks: since === new Date(2026, 11, 1).toISOString() ? 14 : 0,
      kept: 14,
      mostChanged: [],
    },
  }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsRow: ({ description }: { description: string }) => description,
}));
vi.mock("./ScopedSwitch", () => ({}));
vi.mock("./useScopedSettings", () => ({}));
vi.mock("../../hooks/useSettings", () => ({}));

it("stops calling December's picks this month at local midnight", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date(2026, 11, 31, 23, 59, 50) });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(() => root.render(<AutoModelReportRow />));
    expect(host.textContent).toContain("14 picks this month");
    await act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(host.textContent).toBe("");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
