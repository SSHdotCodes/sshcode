// @vitest-environment jsdom
import { act } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot, type Root } from "react-dom/client";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  connected: true,
  openThread: vi.fn(),
  importThreads: vi.fn(),
  createProject: vi.fn(),
  complete: vi.fn(),
  refresh: vi.fn(),
  toast: vi.fn(),
  projects: [] as Array<{ id: string; environmentId: string; workspaceRoot: string }>,
}));
vi.mock("../NoProjectsHero", () => ({ NoProjectsHero: () => null }));
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => mocks.openThread }));
vi.mock("../../state/session", () => ({
  useOwnerActionsRefused: () => false,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: (environments: Array<{ environmentId: string }>) =>
    new Set(environments.map((entry) => entry.environmentId)),
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/agentSessions", () => ({ agentSessionImport: "import" }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { create: "create" } }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "import"
      ? mocks.importThreads
      : command === "create"
        ? mocks.createProject
        : mocks.refresh,
}));
vi.mock("../../onboarding/firstRun", () => ({ useCompleteOnboarding: () => mocks.complete }));
vi.mock("../../state/entities", () => ({
  useProjects: () => mocks.projects,
  readProjects: () => mocks.projects,
}));
vi.mock("../../state/environments", () => {
  const environment = {
    environmentId: "test-env",
    label: "Computer",
    get connection() {
      return { phase: mocks.connected ? "connected" : "connecting" };
    },
    entry: { enabled: true },
  };
  return {
    useEnvironments: () => ({ environments: [environment] }),
    usePrimaryEnvironment: () => environment,
  };
});
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: () => [],
    configValueAtom: () => null,
    refreshProviders: "refresh",
  },
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: (value: unknown) => value }));
vi.mock("../../onboarding/useProjectScans", () => ({
  useProjectScans: () => [
    {
      environmentId: "test-env",
      isPending: false,
      error: null,
      refresh: mocks.refresh,
      data: {
        truncated: false,
        candidates: [
          {
            path: "/project",
            title: "project",
            projectId: "test-project",
            threadCount: 29,
            lastActiveAt: new Date().toISOString(),
            sources: ["codex"],
          },
        ],
      },
    },
  ],
}));
vi.mock("../../connection/onboarding", () => ({ connectPairing: vi.fn() }));
vi.mock("../../state/terminal", () => ({ terminalEnvironment: {} }));
vi.mock("../clerk/useT3ConnectAuthPrompt", () => ({ useT3ConnectAuthPrompt: vi.fn() }));
vi.mock("../../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("../ThreadTerminalDrawer", () => ({ TerminalViewport: () => null }));
vi.mock("../settings/ChatGptWelcomeCoordinator", () => ({ ChatGptWelcomeCoordinator: () => null }));
vi.mock("../settings/CodexSetupSection", () => ({
  CodexSetupSection: () => null,
  AddManagedCodexAccountDialog: () => null,
}));
vi.mock("../cloud/CloudEnvironmentConnectList", () => ({
  CloudEnvironmentConnectRows: () => null,
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: mocks.toast, close: vi.fn(), update: vi.fn() },
}));

import { WelcomeWizard } from "./WelcomeWizard";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  sessionStorage.clear();
  vi.clearAllMocks();
  mocks.connected = true;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  mocks.projects = [{ id: "test-project", environmentId: "test-env", workspaceRoot: "/project" }];
  mocks.complete.mockResolvedValue(undefined);
  mocks.refresh.mockResolvedValue(undefined);
  mocks.importThreads.mockResolvedValue({
    _tag: "Success",
    value: { importedCount: 28, skippedCount: 1 },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(button, `button ${label}`).toBeDefined();
  await act(async () => button!.click());
}

it.each([false, true])(
  "focuses Continue once connected unless the user moved focus (moved: %s)",
  async (moved) => {
    mocks.connected = false;
    const render = () =>
      act(async () => root.render(<WelcomeWizard localAvailable onDone={vi.fn()} />));
    await render();
    // The dialog moves focus on the next frame.
    await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    if (moved) {
      await act(() => {
        [...document.querySelectorAll("button")]
          .find((b) => b.textContent === "Add a computer")!
          .focus();
      });
    }
    mocks.connected = true;
    await render();
    expect(document.activeElement?.textContent).toBe(moved ? "Add a computer" : "Continue");
  },
);

async function openPage(from: string) {
  const { MainAppLocationTracker } = await import("../sidebar/mainAppLocation");
  const { Route } = await import("../../routes/welcome");
  vi.stubGlobal("scrollTo", vi.fn());
  const app = createRootRoute({
    component: () => (
      <>
        <MainAppLocationTracker />
        <Outlet />
      </>
    ),
  });
  const page = (path: string) => createRoute({ getParentRoute: () => app, path });
  Route.update({ id: "/welcome", path: "/welcome", getParentRoute: () => app } as never);
  const router = createRouter({
    routeTree: app.addChildren([
      page("/"),
      page("/draft/$draftId"),
      page("/$environmentId/$threadId"),
      Route as never,
    ]),
    history: createMemoryHistory({ initialEntries: [from] }),
    context: { authGateState: { status: "authenticated" } },
  });
  await router.load();
  await act(async () => root.render(<RouterProvider router={router as never} />));
  return router;
}

async function openSetup(from: string, resume = true) {
  const router = await openPage(from);
  await act(async () => router.navigate({ to: "/welcome", hash: resume ? "agents:test-env" : "" }));
  return router;
}

it.each(["/draft/first-message", "/test-env/chat"])(
  "returns to %s even when the page reloads during agent setup",
  async (from) => {
    const setup = await openSetup(from);
    await act(async () => root.unmount());
    vi.resetModules();
    root = createRoot(container);
    const router = await openPage(setup.state.location.href);
    await click("Continue");
    await click("Do not import projects");
    expect(router.state.location.pathname).toBe(from);
  },
);

it.each(["/draft/first-message", "/test-env/chat"])(
  "returns from agent setup to the chat that asked for it (%s)",
  async (from) => {
    const router = await openSetup(from);
    await click("Continue");
    await click("Do not import projects");
    expect(router.state.location.pathname).toBe(from);
    expect(mocks.openThread).not.toHaveBeenCalled();
  },
);

it("still opens the home page after first-run setup", async () => {
  const router = await openSetup("/", false);
  await click("Continue");
  await click("Continue");
  await click("Do not import projects");
  expect(router.state.location.pathname).toBe("/");
});

it("leaves setup if the imported project disappears before its draft opens", async () => {
  const router = await openSetup("/", false);
  mocks.openThread.mockResolvedValueOnce(null);
  await click("Continue");
  await click("Continue");
  await click("Import 1 project");
  expect(mocks.openThread).toHaveBeenCalledOnce();
  expect(router.state.location.pathname).toBe("/");
});

it("keeps a newer chat open if the imported project fails to open later", async () => {
  const router = await openSetup("/draft/first-message");
  mocks.openThread.mockImplementationOnce(async () => {
    await router.navigate({ href: "/draft/another-chat" });
    throw new Error("Computer disconnected");
  });
  await click("Continue");
  await click("Import 1 project");
  expect(mocks.openThread).toHaveBeenCalledOnce();
  expect(router.state.location.pathname).toBe("/draft/another-chat");
});

it("enters the workspace after a partial import and warns after navigation finishes", async () => {
  let finishNavigation = () => {};
  const navigation = new Promise<void>((resolve) => {
    finishNavigation = resolve;
  });
  const onDone = vi.fn(() => navigation);
  await act(async () => root.render(<WelcomeWizard localAvailable onDone={onDone} />));
  await click("Continue");
  await click("Continue");
  await click("Import 1 project");
  expect(onDone).toHaveBeenCalledWith({
    environmentId: EnvironmentId.make("test-env"),
    projectId: ProjectId.make("test-project"),
  });
  expect(mocks.toast).not.toHaveBeenCalled();
  await act(async () => finishNavigation());
  expect(mocks.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "warning",
      description: "Imported 28 chats. 1 chat could not be imported.",
    }),
  );
  expect(mocks.toast.mock.invocationCallOrder[0]).toBeGreaterThan(
    onDone.mock.invocationCallOrder[0]!,
  );
});

it.each([
  [0, 0, null],
  [29, 0, null],
  [1, 0, null],
  [0, 1, "1 chat could not be imported."],
  [0, 2, "2 chats could not be imported."],
] as const)(
  "finishes setup with %i imported and %i skipped threads",
  async (importedCount, skippedCount, warning) => {
    mocks.importThreads.mockResolvedValue({
      _tag: "Success",
      value: { importedCount, skippedCount },
    });
    const onDone = vi.fn();
    await act(async () => root.render(<WelcomeWizard localAvailable onDone={onDone} />));
    await click("Continue");
    await click("Continue");
    await click("Import 1 project");
    expect(onDone).toHaveBeenCalledOnce();
    if (warning === null && importedCount > 0) {
      expect(mocks.toast).toHaveBeenCalledWith({
        type: "success",
        title: `Imported ${importedCount} ${importedCount === 1 ? "chat" : "chats"}`,
      });
    } else if (warning === null) {
      expect(mocks.toast).not.toHaveBeenCalled();
    } else {
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "warning", description: warning }),
      );
    }
  },
);

it("keeps setup open when saving completion fails and preserves the import warning on retry", async () => {
  mocks.complete.mockRejectedValueOnce(new Error("settings unavailable"));
  const onDone = vi.fn();
  await act(async () => root.render(<WelcomeWizard localAvailable onDone={onDone} />));
  await click("Continue");
  await click("Continue");
  await click("Import 1 project");
  expect(onDone).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledWith(
    expect.objectContaining({ type: "error", title: "Could not finish setup" }),
  );
  await click("Do not import projects");
  expect(onDone).toHaveBeenCalledOnce();
  expect(mocks.importThreads).toHaveBeenCalledOnce();
  expect(mocks.toast).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "warning",
      description: "Imported 28 chats. 1 chat could not be imported.",
    }),
  );
});
