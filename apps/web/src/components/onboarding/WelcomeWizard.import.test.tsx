import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  projectFolderFailureMessage,
  type AgentSessionProjectCandidate,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
type Project = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
type CreateProjectInput = {
  environmentId: EnvironmentId;
  input: { projectId: ProjectId; workspaceRoot: string };
};
const state = vi.hoisted(() => ({
  selectedEnvironment: "primary",
  registry: null as AtomRegistry.AtomRegistry | null,
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  projects: null as Atom.Writable<ReadonlyArray<Project>> | null,
  providers: null as Atom.Atom<ReadonlyArray<never>> | null,
  config: null as Atom.Atom<null> | null,
  candidates: [] as AgentSessionProjectCandidate[],
  /** A second computer, whose projects are still being looked for while this is null. */
  second: undefined as Atom.Writable<AgentSessionProjectCandidate[] | null> | undefined,
  hideNames: false,
  scanError: null as string | null,
  createProject: vi.fn(),
  importThreads: vi.fn(),
  refreshProviders: vi.fn(),
  connectPairing: vi.fn(),
  completeOnboarding: vi.fn(),
  toast: vi.fn(),
  onDone: vi.fn(),
  scan: vi.fn(),
  refreshScan: vi.fn(),
}));

vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: undefined }));
vi.mock("@t3tools/client-runtime/state/session", () => ({
  createEnvironmentSessionAtoms: () => ({
    sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
    ownerAccessAtom: () => Atom.make(() => "owner" as const),
  }),
}));
vi.mock("../../rpc/atomRegistry", () => ({
  get appAtomRegistry() {
    return state.registry;
  },
}));
vi.mock("@clerk/react", () => ({ useAuth: () => ({ isLoaded: true, isSignedIn: false }) }));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: state.hideNames }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("../../hooks/useTheme", () => ({ mountOnboardingTheme: () => () => {} }));
vi.mock("../../hooks/useLocalStorage", () => ({ useLocalStorage: () => [false, () => {}] }));
vi.mock("../../hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: vi.fn(), copied: false }),
}));
vi.mock("../../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("../clerk/useT3ConnectAuthPrompt", () => ({ useT3ConnectAuthPrompt: vi.fn() }));
vi.mock("../../onboarding/firstRun", () => ({
  useCompleteOnboarding: () => state.completeOnboarding,
}));
vi.mock("../../env", () => ({ isElectron: false }));
vi.mock("../../state/environments", () => {
  const environment = (environmentId: string) => ({
    environmentId,
    label: environmentId,
    connection: { phase: "connected" },
    entry: { enabled: true, target: { _tag: "DirectConnectionTarget" } },
  });
  const primary = environment("primary");
  return {
    usePrimaryEnvironment: () => primary,
    useEnvironments: () => ({
      environments: [
        environment(state.selectedEnvironment),
        ...(state.second ? [environment("second")] : []),
      ],
    }),
  };
});
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: () => state.providers,
    configValueAtom: () => state.config,
    refreshProviders: "refreshProviders",
  },
}));
vi.mock("../../state/entities", async () => {
  const { useAtomValue } = await import("@effect/atom-react");
  return {
    useProjects: () => useAtomValue(state.projects!),
    readProjects: () => state.registry!.get(state.projects!),
  };
});
vi.mock("../../state/projects", () => ({ projectEnvironment: { create: "createProject" } }));
vi.mock("../../state/agentSessions", () => ({
  agentSessionScan: (query: { environmentId: EnvironmentId }) => query,
  agentSessionImport: "importThreads",
}));
const NO_SECOND = Atom.make(null);
vi.mock("../../onboarding/useProjectScans", async () => {
  const { useAtomValue } = await import("@effect/atom-react");
  return {
    useProjectScans: (ids: EnvironmentId[]) => {
      const second = useAtomValue(state.second ?? NO_SECOND);
      return ids.map((environmentId) => {
        state.scan({ environmentId });
        const candidates = environmentId === "second" ? second : state.candidates;
        return {
          environmentId,
          data: candidates && { candidates, truncated: false },
          isPending: candidates === null,
          error: state.scanError,
          refresh: state.refreshScan,
        };
      });
    },
  };
});
vi.mock("../ui/dialog", () => ({
  Dialog: "div",
  DialogPopup: "div",
  DialogTitle: "div",
  DialogHeader: "div",
}));
vi.mock("../ui/wizard", () => ({
  WizardPanel: "div",
  WizardSteps: "div",
  WizardPopup: "div",
  WizardHeader: "div",
}));
vi.mock("../ui/scroll-area", () => ({ ScrollArea: "div" }));
vi.mock("../ui/tooltip", () => ({ Tooltip: "div", TooltipTrigger: "span", TooltipPopup: "span" }));
vi.mock("../../connection/onboarding", () => ({ connectPairing: "connectPairing" }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (
    command: "createProject" | "importThreads" | "refreshProviders" | "connectPairing",
  ) => state[command],
}));
vi.mock("../../state/terminal", () => ({ terminalEnvironment: {} }));
vi.mock("../ThreadTerminalDrawer", () => ({ TerminalViewport: "div" }));
vi.mock("../cloud/CloudEnvironmentConnectList", () => ({ CloudEnvironmentConnectRows: "div" }));
vi.mock("../settings/ChatGptWelcomeCoordinator", () => ({ ChatGptWelcomeCoordinator: () => null }));
vi.mock("../settings/CodexSetupSection", () => ({
  CodexSetupSection: () => null,
  AddManagedCodexAccountDialog: () => null,
}));
vi.mock("../settings/providerDriverMeta", () => ({
  providerClients: { get: () => ({ label: "Agent" }) },
}));
vi.mock("../settings/providerStatus", () => ({
  getProviderSummary: () => ({ headline: "Checking", detail: null }),
}));
vi.mock("../ui/button", () => ({ Button: "button" }));
vi.mock("../ui/input", () => ({ Input: "input" }));
vi.mock("../ui/checkbox", () => ({ Checkbox: "input" }));
vi.mock("../ui/collapsible", () => ({
  Collapsible: "div",
  CollapsiblePanel: "div",
  CollapsibleTrigger: "button",
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: state.toast, close: vi.fn(), update: vi.fn() },
}));

import { WelcomeWizard } from "./WelcomeWizard";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const permissionMessage = "This connection cannot import projects or chat history.";
let renderer: ReactTestRenderer | undefined;

function session(scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState {
  return {
    authenticated: true,
    scopes: [AuthOrchestrationReadScope, ...scopes],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
}

function setGrant(environmentId: EnvironmentId, allowed: boolean) {
  state.registry!.set(
    state.sessions.get(environmentId)!,
    AsyncResult.success(session(allowed ? [AuthOrchestrationOperateScope] : [])),
  );
}

function candidate(path: string): AgentSessionProjectCandidate {
  return {
    path,
    title: path.split("/").at(-1)!,
    sources: ["codex"],
    threadCount: 10,
    lastActiveAt: new Date(Date.now() - 60_000).toISOString(),
    alreadyImported: false,
  };
}

function recordProject({ environmentId, input }: CreateProjectInput) {
  state.registry!.set(state.projects!, [
    ...state.registry!.get(state.projects!),
    { id: input.projectId, environmentId, workspaceRoot: input.workspaceRoot },
  ]);
  return AsyncResult.success(undefined);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function text(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(text).join("");
}

function button(label: string) {
  const found = renderer!.root.findAllByType("button").find((node) => text(node) === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

async function click(label: string) {
  const target = button(label);
  expect(target.props.disabled).not.toBe(true);
  await act(async () => target.props.onClick());
}

async function mountImport(remote = false) {
  state.selectedEnvironment = remote ? "remote" : "primary";
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={state.registry!}>
        <WelcomeWizard localAvailable={!remote} onDone={state.onDone} />
      </RegistryContext.Provider>,
    );
  });
  await click("Continue");
  await click("Continue");
  expect(text(renderer!.root)).toContain("Import your projects");
}

beforeEach(() => {
  state.hideNames = false;
  state.scanError = null;
  state.second = undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { activeElement: null, body: {}, getElementById: () => null }),
  );
  state.registry = AtomRegistry.make();
  for (const id of [primaryId, remoteId, EnvironmentId.make("second")]) {
    state.sessions.set(
      id,
      Atom.make<SessionResult>(AsyncResult.success(session([AuthOrchestrationOperateScope]))).pipe(
        Atom.keepAlive,
      ),
    );
  }
  state.projects = Atom.make<ReadonlyArray<Project>>([]).pipe(Atom.keepAlive);
  state.providers = Atom.make<ReadonlyArray<never>>([]).pipe(Atom.keepAlive);
  state.config = Atom.make(null).pipe(Atom.keepAlive);
  state.candidates = [candidate("/projects/first"), candidate("/projects/second")];
  state.createProject
    .mockReset()
    .mockImplementation(async (input: CreateProjectInput) => recordProject(input));
  state.importThreads
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ importedCount: 1, skippedCount: 0 }));
  state.refreshProviders.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.connectPairing.mockReset().mockResolvedValue(AsyncResult.success(remoteId));
  state.completeOnboarding.mockReset().mockResolvedValue(undefined);
  state.onDone.mockReset();
  state.toast.mockReset();
  state.scan.mockReset();
  state.refreshScan.mockReset();
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  state.registry?.dispose();
  state.sessions.clear();
  vi.unstubAllGlobals();
});

it("keeps scanning, choosing and skipping available to a paired read-only environment", async () => {
  setGrant(remoteId, false);
  await mountImport(true);
  expect(state.scan).toHaveBeenCalledWith(expect.objectContaining({ environmentId: remoteId }));
  expect(text(renderer!.root)).toContain("/projects/first");
  expect(button("Import 2 projects").props.disabled).toBe(true);
  expect(text(renderer!.root)).toContain(permissionMessage);
  await click("Do not import projects");
  expect(state.createProject).not.toHaveBeenCalled();
  expect(state.importThreads).not.toHaveBeenCalled();
  expect(state.completeOnboarding).toHaveBeenCalledOnce();
  expect(state.onDone).toHaveBeenCalledOnce();
});

it("waits for the selected grant and enables import when it arrives", async () => {
  state.registry!.set(state.sessions.get(primaryId)!, AsyncResult.initial());
  await mountImport();
  expect(button("Import 2 projects").props.disabled).toBe(true);
  await act(async () => setGrant(primaryId, true));
  await click("Import 2 projects");
  expect(state.createProject).toHaveBeenCalledTimes(2);
  expect(state.importThreads).toHaveBeenCalledTimes(2);
  expect(state.onDone).toHaveBeenCalledWith(expect.objectContaining({ environmentId: primaryId }));
});

it("preserves selections and denies a retained action using the paired environment's fresh grant", async () => {
  await mountImport(true);
  await act(async () => {
    renderer!.root.findAllByType("input")[1]!.props.onCheckedChange(false);
  });
  const retainedImport = button("Import 1 project").props.onClick;
  await act(async () => {
    setGrant(remoteId, false);
    retainedImport();
  });
  expect(button("Import 1 project").props.disabled).toBe(true);
  expect(renderer!.root.findAllByType("input")[1]!.props.checked).toBe(false);
  expect(text(renderer!.root)).toContain(permissionMessage);
  expect(state.createProject).not.toHaveBeenCalled();
  expect(state.importThreads).not.toHaveBeenCalled();
  expect(state.onDone).not.toHaveBeenCalled();

  await act(async () => setGrant(remoteId, true));
  expect(text(renderer!.root)).not.toContain(permissionMessage);
  await click("Import 1 project");
  expect(state.createProject).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ environmentId: remoteId }),
  );
  expect(state.importThreads).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ environmentId: remoteId }),
  );
});

it("rechecks after project creation and can retry its history without recreating the project", async () => {
  const creation = deferred<void>();
  state.createProject.mockImplementationOnce(async (input: CreateProjectInput) => {
    await creation.promise;
    return recordProject(input);
  });
  await mountImport();
  await click("Import 2 projects");
  expect(state.createProject).toHaveBeenCalledOnce();
  await act(async () => {
    setGrant(primaryId, false);
    creation.resolve();
    await creation.promise;
  });
  expect(state.importThreads).not.toHaveBeenCalled();
  expect(state.createProject).toHaveBeenCalledOnce();
  expect(state.onDone).not.toHaveBeenCalled();
  expect(text(renderer!.root)).toContain(permissionMessage);

  await act(async () => setGrant(primaryId, true));
  await click("Import 2 projects");
  expect(state.createProject).toHaveBeenCalledTimes(2);
  expect(state.importThreads).toHaveBeenCalledTimes(2);
  expect(state.onDone).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "rechecks after history import before the next project write (existing: %s)",
  async (existing) => {
    if (existing) {
      const projectId = ProjectId.make("second-existing");
      state.candidates[1] = { ...state.candidates[1]!, projectId };
      state.registry!.set(state.projects!, [
        { id: projectId, environmentId: primaryId, workspaceRoot: "/projects/second" },
      ]);
    }
    const imported = deferred<{ importedCount: number; skippedCount: number }>();
    state.importThreads.mockImplementationOnce(async () =>
      AsyncResult.success(await imported.promise),
    );
    await mountImport();
    await click("Import 2 projects");
    expect(state.createProject).toHaveBeenCalledOnce();
    expect(state.importThreads).toHaveBeenCalledOnce();
    await act(async () => {
      setGrant(primaryId, false);
      imported.resolve({ importedCount: 1, skippedCount: 0 });
      await imported.promise;
    });
    expect(state.createProject).toHaveBeenCalledOnce();
    expect(state.importThreads).toHaveBeenCalledOnce();
    expect(state.onDone).not.toHaveBeenCalled();
    expect(text(renderer!.root)).toContain(permissionMessage);

    await act(async () => setGrant(primaryId, true));
    await click("Import 2 projects");
    expect(state.createProject).toHaveBeenCalledTimes(existing ? 1 : 2);
    expect(state.importThreads).toHaveBeenCalledTimes(2);
    expect(state.onDone).toHaveBeenCalledOnce();
  },
);

it("stays open and says why when none of the projects could be added", async () => {
  state.createProject.mockImplementation(async () =>
    AsyncResult.failure(Cause.fail(new Error("The disk is full."))),
  );
  await mountImport();
  await click("Import 2 projects");
  expect(state.onDone).not.toHaveBeenCalled();
  expect(state.completeOnboarding).not.toHaveBeenCalled();
  expect(text(renderer!.root)).toContain("Could not add the projects. The disk is full.");

  // Once one is there, setup goes on, and the message is gone.
  state.createProject.mockImplementation(async (input: CreateProjectInput) => recordProject(input));
  await click("Import 2 projects");
  expect(state.onDone).toHaveBeenCalledOnce();
  expect(text(renderer!.root)).not.toContain("Could not add the projects.");
});

it.each([true, false])("respects privacy in a failed project scan (hidden: %s)", async (hidden) => {
  state.hideNames = hidden;
  state.scanError = "Cannot read /projects/private.";
  await mountImport();
  expect(text(renderer!.root)).toContain("Could not check projects.");
  expect(text(renderer!.root).includes(state.scanError)).toBe(!hidden);
  await click("Try again");
  expect(state.refreshScan).toHaveBeenCalledOnce();
});

it("keeps an unreadable project folder hidden in the error too", async () => {
  state.hideNames = true;
  state.createProject.mockImplementation(async ({ input }: CreateProjectInput) =>
    AsyncResult.failure(
      Cause.fail(
        new Error(projectFolderFailureMessage("workspace_root_stat_failed", input.workspaceRoot)),
      ),
    ),
  );
  await mountImport();
  await click("Import 2 projects");
  expect(text(renderer!.root)).toContain("Could not add the projects.");
  expect(text(renderer!.root)).not.toContain("/projects/");
  expect(state.onDone).not.toHaveBeenCalled();
});

it("lets the user fix one unreadable folder and retry without importing the others twice", async () => {
  const failure = projectFolderFailureMessage("workspace_root_stat_failed", "/projects/first");
  state.createProject.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(failure))));
  await mountImport();
  await click("Import 2 projects");
  expect(state.onDone).not.toHaveBeenCalled();
  expect(text(renderer!.root)).toContain("Could not add 1 of 2 projects.");
  expect(text(renderer!.root)).toContain(failure);
  expect(state.importThreads).toHaveBeenCalledOnce();

  await click("Import 2 projects");
  expect(state.createProject.mock.calls.map(([request]) => request.input.workspaceRoot)).toEqual([
    "/projects/first",
    "/projects/second",
    "/projects/first",
  ]);
  expect(state.importThreads).toHaveBeenCalledTimes(2);
  expect(state.toast).toHaveBeenCalledWith({ type: "success", title: "Imported 2 chats" });
  expect(state.onDone).toHaveBeenCalledExactlyOnceWith({
    environmentId: primaryId,
    projectId: state.createProject.mock.calls[2]![0].input.projectId,
  });
});

it("can open the projects already added when the rest could not be added", async () => {
  state.hideNames = true;
  state.createProject.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Cannot open /projects/first."))),
  );
  await mountImport();
  await click("Import 2 projects");
  expect(text(renderer!.root)).not.toContain("/projects/");
  expect(text(renderer!.root)).toContain("Could not add 1 of 2 projects.");
  await click("Continue with added projects");
  expect(state.importThreads).toHaveBeenCalledOnce();
  expect(state.toast).toHaveBeenCalledWith({ type: "success", title: "Imported 1 chat" });
  expect(state.onDone).toHaveBeenCalledExactlyOnceWith({
    environmentId: primaryId,
    projectId: state.createProject.mock.calls[1]![0].input.projectId,
  });
});

it("reuses the original request when a project creation reply never arrived", async () => {
  state.createProject.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await mountImport();
  await click("Import 2 projects");
  expect(state.onDone).not.toHaveBeenCalled();
  expect(text(renderer!.root)).toContain("The computer did not answer.");
  await click("Import 2 projects");
  expect(state.createProject).toHaveBeenCalledTimes(3);
  expect(state.createProject.mock.calls[2]).toEqual(state.createProject.mock.calls[0]);
  expect(state.importThreads).toHaveBeenCalledTimes(2);
  expect(state.onDone).toHaveBeenCalledOnce();
});

it("ticks the active projects of a computer that answers after something was unticked", async () => {
  state.second = Atom.make<AgentSessionProjectCandidate[] | null>(null).pipe(Atom.keepAlive);
  await mountImport();
  const box = renderer!.root
    .findAllByType("input")
    .find((node) => text(node.parent!).includes("/projects/first"))!;
  await act(async () => box.props.onCheckedChange(false));
  expect(text(renderer!.root)).toContain("1 of 2 selected");
  await act(async () => state.registry!.set(state.second!, [candidate("/projects/third")]));
  expect(text(renderer!.root)).toContain("2 of 3 selected");
  await click("Select none");
  expect(text(renderer!.root)).toContain("0 of 3 selected");
});

it("completes accepted imports when permission is revoked after the final server write", async () => {
  state.candidates = state.candidates.slice(0, 1);
  const imported = deferred<{ importedCount: number; skippedCount: number }>();
  state.importThreads.mockImplementationOnce(async () =>
    AsyncResult.success(await imported.promise),
  );
  await mountImport();
  await click("Import 1 project");
  await act(async () => {
    setGrant(primaryId, false);
    imported.resolve({ importedCount: 1, skippedCount: 0 });
    await imported.promise;
  });
  expect(state.createProject).toHaveBeenCalledOnce();
  expect(state.importThreads).toHaveBeenCalledOnce();
  expect(state.completeOnboarding).toHaveBeenCalledOnce();
  expect(state.onDone).toHaveBeenCalledOnce();
});

it("finishes setup when the computer drops before the imported project shows up", async () => {
  state.candidates = state.candidates.slice(0, 1);
  state.createProject.mockImplementation(async () => AsyncResult.success(undefined));
  await mountImport();
  vi.useFakeTimers();
  try {
    await click("Import 1 project");
    expect(button("Importing…").props.disabled).toBe(true);
    expect(state.onDone).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
  } finally {
    vi.useRealTimers();
  }
  expect(state.completeOnboarding).toHaveBeenCalledOnce();
  expect(state.onDone).toHaveBeenCalledExactlyOnceWith(undefined);
});

it("keeps a computer unticked while another one is being added", async () => {
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const pairing = deferred<unknown>();
  state.connectPairing.mockImplementationOnce(() => pairing.promise);
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={state.registry!}>
        <WelcomeWizard localAvailable onDone={state.onDone} />
      </RegistryContext.Provider>,
    );
  });
  const box = () => renderer!.root.find((node) => node.props.onCheckedChange !== undefined);
  await act(async () =>
    renderer!.root
      .findByProps({ id: "onboarding-pairing-url" })
      .props.onChange({ currentTarget: { value: "https://remote.test/pair#token=code" } }),
  );
  await act(async () => renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  expect(box().props.checked).toBe(true);
  await act(async () => box().props.onCheckedChange(false));
  await act(async () => pairing.resolve(AsyncResult.success(remoteId)));
  expect(box().props.checked).toBe(false);
});

it("names no computer, project or folder in any step while names are hidden", async () => {
  state.hideNames = true;
  state.selectedEnvironment = "remote";
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={state.registry!}>
        <WelcomeWizard localAvailable={false} onDone={state.onDone} />
      </RegistryContext.Provider>,
    );
  });
  const computer = text(renderer!.root).match(/Computer [0-9a-z]{7}/)?.[0];
  expect(computer).toBeDefined();
  await click("Continue");
  // The same computer under the same name in the next step.
  expect(text(renderer!.root)).toContain(computer!);
  expect(text(renderer!.root)).not.toContain("remote");
  await click("Continue");
  expect(text(renderer!.root)).toMatch(/Project [0-9a-z]{7}/);
  expect(text(renderer!.root)).not.toMatch(/first|second|projects\//);
  await click("Import 2 projects");
  expect(state.createProject.mock.calls[0]![0].input).toMatchObject({
    title: "first",
    workspaceRoot: "/projects/first",
  });
});

it("retries a timed-out import with the original project and request even with names hidden", async () => {
  state.hideNames = true;
  state.createProject.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail({ _tag: "RpcClientError" })),
  );
  await mountImport();
  await click("Import 2 projects");
  const error = text(renderer!.root);
  await click("Import 2 projects");
  expect(state.createProject.mock.calls[2]).toEqual(state.createProject.mock.calls[0]);
  expect(error).toContain("The computer did not answer.");
  expect(error).not.toContain("Could not add");
  expect(state.onDone).toHaveBeenCalledOnce();
});

it("counts confirmed chats and asks to check the rest if an import lost its reply", async () => {
  state.importThreads.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await mountImport();
  await click("Import 2 projects");
  expect(state.toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "warning",
      title: expect.stringMatching(/check/i),
      description: expect.stringMatching(/Imported 1 chat.*confirm/i),
    }),
  );
});

it("keeps the first request through a retry that could not be sent, and says so", async () => {
  const offline = new EnvironmentRpcUnavailableError({
    environmentId: "mac",
    message: "Mac was not connected.",
    notSent: true,
  });
  state.createProject
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(offline)))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(offline)))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(offline)));
  await mountImport();
  await click("Import 2 projects");
  await click("Import 2 projects");
  expect(text(renderer!.root)).toContain("Could not add the projects. Mac was not connected.");
  await click("Import 2 projects");
  expect(state.createProject.mock.calls[4]).toEqual(state.createProject.mock.calls[0]);
});
