// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  isReady: true,
  pending: false,
  environments: [] as { readonly environmentId: string }[],
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: state.environments, isReady: state.isReady }),
  usePrimaryEnvironmentPending: () => state.pending,
}));
vi.mock("../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (_atom: unknown, select: (presentations: unknown) => unknown) =>
    select(new Map(state.environments.map((entry) => [entry.environmentId, entry]))),
}));
vi.mock("../WorkspacePageHeader", () => ({ WorkspacePageHeader: () => null }));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));

import { WorkflowsBetaGate } from "./WorkflowsBetaGate";

const tower = EnvironmentId.make("tower");
const computer = (id: string, phase: string, beta: boolean | null) => ({
  environmentId: EnvironmentId.make(id),
  connection: { phase },
  serverConfig: beta === null ? null : { settings: { workflowsBeta: beta } },
});
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, { isReady: true, pending: false, environments: [] });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const page = async (environmentId?: EnvironmentId) => {
  await act(async () =>
    root.render(
      <WorkflowsBetaGate {...(environmentId ? { environmentId } : {})}>The page</WorkflowsBetaGate>,
    ),
  );
  return container.textContent;
};

it("waits for the computer of a link instead of saying that the beta is off", async () => {
  state.isReady = false;
  expect(await page(tower)).toBe("Loading workflows…");
  Object.assign(state, { isReady: true, pending: true });
  expect(await page(tower)).toBe("Loading workflows…");
  state.environments = [computer("mac", "connected", false), computer("tower", "connecting", null)];
  expect(await page(tower)).toBe("Loading workflows…");
  state.environments = [computer("mac", "connected", false), computer("tower", "connected", true)];
  expect(await page(tower)).toBe("The page");
  state.environments = [computer("tower", "connected", false)];
  expect(await page(tower)).toContain("Workflows beta is turned off");
});

it("says that the computer is away, and does not wait for it", async () => {
  state.environments = [
    computer("mac", "connected", true),
    computer("tower", "reconnecting", null),
  ];
  expect(await page(tower)).toContain("No connected computer");
  expect(await page()).toBe("The page");
});
