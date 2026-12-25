// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { query, computer } = vi.hoisted(() => ({
  query: { data: null as unknown, error: null as string | null, refresh: vi.fn() },
  computer: {
    environmentId: "local",
    label: "Mac",
    connection: { phase: "connected" },
    serverConfig: { environment: { platform: { os: "darwin" } } },
  },
}));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => true,
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  useLocation: () => "",
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => query }));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironment: () => null,
  useEnvironment: () => null,
  useEnvironments: () => ({ isReady: true, error: null, refresh: vi.fn() }),
}));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => null,
  useSettingsScope: () => ({
    scope: { kind: "environment", environmentId: EnvironmentId.make("local") },
    environments: [computer],
    connectedEnvironments: [computer],
    environment: computer,
  }),
}));

import { ScheduledTasksSettings } from "./ScheduledTasksSettings";

it("can ask again for scheduled tasks that could not be read", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  query.error = "Could not list schedule tasks.";
  query.refresh.mockImplementation(() => {
    query.error = null;
    query.data = { tasks: [] };
  });
  await act(async () => root.render(<ScheduledTasksSettings />));
  expect(host.textContent).toContain("Could not load scheduled tasks");
  const retry = [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again");
  await act(async () => retry?.click());
  await act(async () => root.render(<ScheduledTasksSettings key="again" />));
  expect(host.textContent).toContain("No scheduled tasks");
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
