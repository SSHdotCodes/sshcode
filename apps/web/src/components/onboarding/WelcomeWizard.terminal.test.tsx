import { RegistryContext } from "@effect/atom-react";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  AuthTerminalOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ResolvedKeybindingsConfig,
  type ServerProvider,
  type ServerSettings,
  type TerminalCloseInput,
  type TerminalOpenInput,
  type TerminalWriteInput,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
type CommandResult = AsyncResult.AsyncResult<void, Error>;
type Request<Input> = { environmentId: EnvironmentId; input: Input };
type SetupConfig = {
  cwd: string;
  settings: ServerSettings;
  environment: { platform: { os: "darwin" } };
  keybindings: ResolvedKeybindingsConfig;
};
const state = vi.hoisted(() => ({
  registry: null as AtomRegistry.AtomRegistry | null,
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  providers: new Map<EnvironmentId, Atom.Writable<ReadonlyArray<ServerProvider>>>(),
  configs: new Map<EnvironmentId, Atom.Atom<SetupConfig>>(),
  access: "owner" as "owner" | "not-owner",
  hideNames: false,
  open: vi.fn<(request: Request<TerminalOpenInput>) => Promise<CommandResult>>(),
  write: vi.fn<(request: Request<TerminalWriteInput>) => Promise<CommandResult>>(),
  close: vi.fn<(request: Request<TerminalCloseInput>) => Promise<CommandResult>>(),
  refresh: vi.fn(),
  pair: vi.fn(),
  createProject: vi.fn(),
  importThreads: vi.fn(),
  complete: vi.fn<() => Promise<void>>(),
  done: vi.fn(),
}));

vi.mock("~/hooks/usePrivacyMode", async () => ({
  ...(await import("~/test/namesShown")),
  usePrivacyMode: () => state.hideNames,
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: undefined }));
vi.mock("@t3tools/client-runtime/state/session", () => ({
  createEnvironmentSessionAtoms: () => ({
    sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
    ownerAccessAtom: () => Atom.make(() => state.access),
  }),
}));
vi.mock("../../rpc/atomRegistry", () => ({
  get appAtomRegistry() {
    return state.registry;
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [remoteEnvironment] }),
  usePrimaryEnvironment: () => primaryEnvironment,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: (id: EnvironmentId) => state.providers.get(id)!,
    configValueAtom: (id: EnvironmentId) => state.configs.get(id)!,
    refreshProviders: "refresh",
  },
}));
vi.mock("../../state/terminal", () => ({
  terminalEnvironment: { open: "open", write: "write", close: "close" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (
    command: "open" | "write" | "close" | "refresh" | "pair" | "createProject" | "importThreads",
  ) => state[command],
}));
vi.mock("../../connection/onboarding", () => ({ connectPairing: "pair" }));
vi.mock("../../state/agentSessions", () => ({
  agentSessionImport: "importThreads",
  agentSessionScan: vi.fn(),
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: { create: "createProject" } }));
vi.mock("../../state/entities", () => ({ readProjects: () => [], useProjects: () => [] }));
vi.mock("../../onboarding/useProjectScans", () => ({ useProjectScans: () => [] }));
vi.mock("../ui/dialog", () => ({
  Dialog: "div",
  DialogPopup: "div",
  DialogTitle: "div",
  DialogHeader: "div",
}));
vi.mock("../ui/wizard", () => ({
  WizardPanel: "div",
  WizardPopup: "div",
  WizardHeader: "div",
  WizardSteps: ({ onStepChange }: { onStepChange: (step: number) => void }) => (
    <button onClick={() => onStepChange(0)}>Back</button>
  ),
}));
vi.mock("../ui/scroll-area", () => ({ ScrollArea: "div" }));
vi.mock("../../onboarding/firstRun", () => ({ useCompleteOnboarding: () => state.complete }));
vi.mock("../../hooks/useTheme", () => ({ mountOnboardingTheme: () => undefined }));
vi.mock("../../hooks/useLocalStorage", () => ({ useLocalStorage: () => [false, vi.fn()] }));
vi.mock("../../hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: vi.fn(), isCopied: false }),
}));
vi.mock("../../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("../clerk/useT3ConnectAuthPrompt", () => ({ useT3ConnectAuthPrompt: vi.fn() }));
vi.mock("@clerk/react", () => ({ useAuth: vi.fn() }));
vi.mock("../../env", () => ({ isElectron: false }));
vi.mock("../../providerInstances", () => ({ resolveDefaultProviderModelSelection: vi.fn() }));
vi.mock("../settings/ChatGptWelcomeCoordinator", () => ({ ChatGptWelcomeCoordinator: () => null }));
vi.mock("../settings/CodexSetupSection", () => ({
  CodexSetupSection: () => <span>In-app ChatGPT sign-in</span>,
  AddManagedCodexAccountDialog: () => null,
}));
vi.mock("../settings/providerDriverMeta", () => ({
  providerClients: { get: (driver: string) => ({ label: driver }) },
}));
vi.mock("../cloud/CloudEnvironmentConnectList", () => ({
  CloudEnvironmentConnectRows: () => null,
}));
vi.mock("../ThreadTerminalDrawer", () => ({
  TerminalViewport: () => <div data-terminal-viewport />,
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
  toastManager: { add: vi.fn(), update: vi.fn(), close: vi.fn() },
}));

import { WelcomeWizard } from "./WelcomeWizard";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("paired-remote");
const primaryEnvironment = {
  environmentId: primaryId,
  label: "This computer",
  connection: { phase: "connected" },
  entry: {
    enabled: true,
    target: new PrimaryConnectionTarget({
      environmentId: primaryId,
      label: "This computer",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    }),
  },
} as const;
const remoteEnvironment = {
  environmentId: remoteId,
  label: "Paired computer",
  connection: { phase: "connected" },
  entry: {
    enabled: true,
    target: new BearerConnectionTarget({
      environmentId: remoteId,
      label: "Paired computer",
      connectionId: "paired-remote",
    }),
  },
} as const;
const missingClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-work"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: false,
  version: null,
  status: "error",
  auth: { status: "unknown" },
  checkedAt: "2026-09-05T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const signedOutCodex: ServerProvider = {
  ...missingClaude,
  instanceId: ProviderInstanceId.make("codex-work"),
  driver: ProviderDriverKind.make("codex"),
  installed: true,
  auth: { status: "unauthenticated" },
};
const session = (scopes: readonly AuthEnvironmentScope[]): AuthSessionState => ({
  authenticated: true,
  scopes,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  },
});
function setAccess(environmentId: EnvironmentId, allowed: boolean) {
  state.registry!.set(
    state.sessions.get(environmentId)!,
    AsyncResult.success(session(allowed ? [AuthTerminalOperateScope] : [])),
  );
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
let renderer: ReactTestRenderer | undefined;
function button(label: string) {
  return renderer!.root.findAllByType("button").find((node) => text(node) === label)!;
}
async function click(label: string) {
  const node = button(label);
  expect(node).toBeDefined();
  expect(node.props.disabled).not.toBe(true);
  await act(async () => node.props.onClick());
}
function hasViewport() {
  return renderer!.root.findAllByProps({ "data-terminal-viewport": true }).length > 0;
}
async function enterRemoteAgents() {
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={state.registry!}>
        <WelcomeWizard localAvailable onDone={state.done} />
      </RegistryContext.Provider>,
    );
  });
  await click("Continue");
  expect(text(renderer!.root)).toContain("Paired computer");
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { activeElement: null, body: {}, getElementById: () => null }),
  );
  state.registry = AtomRegistry.make();
  for (const id of [primaryId, remoteId]) {
    state.sessions.set(
      id,
      Atom.make<SessionResult>(AsyncResult.success(session([AuthTerminalOperateScope]))).pipe(
        Atom.keepAlive,
      ),
    );
    state.providers.set(
      id,
      Atom.make<ReadonlyArray<ServerProvider>>([missingClaude, signedOutCodex]).pipe(
        Atom.keepAlive,
      ),
    );
    state.configs.set(
      id,
      Atom.make<SetupConfig>({
        cwd: `/fixtures/${id}`,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [signedOutCodex.instanceId]: {
              driver: signedOutCodex.driver,
              config: { binaryPath: "/opt/codex-work", setupMode: "existing" },
            },
          },
        },
        environment: { platform: { os: "darwin" } },
        keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      }),
    );
  }
  state.open.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.write.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.close.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.access = "owner";
  state.hideNames = false;
  state.refresh.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.pair.mockReset().mockResolvedValue(AsyncResult.success(remoteId));
  state.complete.mockReset().mockResolvedValue(undefined);
  state.done.mockReset();
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  state.registry?.dispose();
  state.sessions.clear();
  state.providers.clear();
  state.configs.clear();
  vi.unstubAllGlobals();
});

describe("welcome agent terminal setup", () => {
  it.each([true, false])(
    "respects hidden paths in an existing Codex error (hidden: %s)",
    async (hidden) => {
      state.hideNames = hidden;
      const path = "/example/private/config.toml";
      state.registry!.set(state.providers.get(remoteId)!, [
        {
          ...signedOutCodex,
          status: "warning",
          auth: { status: "authenticated" },
          message: `Codex cannot read its settings. Check ${path}.`,
        },
      ]);
      await enterRemoteAgents();
      const page = text(renderer!.root);
      expect(page).toContain("Needs attention");
      expect(page.includes(path)).toBe(!hidden);
    },
  );

  it("shows how to use Gemini without installing Claude or Codex", async () => {
    state.registry!.set(state.providers.get(remoteId)!, [
      missingClaude,
      { ...signedOutCodex, installed: false, auth: { status: "unknown" } },
    ]);
    await enterRemoteAgents();
    expect(text(renderer!.root)).toContain("Antigravity for Gemini");
    expect(text(renderer!.root)).toContain("Settings › Providers");
    await click("Continue");
    await click("Finish");
    expect(state.open).not.toHaveBeenCalled();
    expect(state.done).toHaveBeenCalledOnce();
  });

  it("disables both setup actions for the paired read-only connection and preserves local completion", async () => {
    setAccess(remoteId, false);
    await enterRemoteAgents();
    expect(button("Install").props.disabled).toBe(true);
    expect(button("Sign in").props.disabled).toBe(true);
    expect(text(renderer!.root)).toContain("This connection cannot control terminals.");
    await act(async () => {
      button("Install").props.onClick();
      button("Sign in").props.onClick();
    });
    expect(state.open).not.toHaveBeenCalled();
    expect(state.write).not.toHaveBeenCalled();
    expect(state.close).not.toHaveBeenCalled();
    await click("Continue");
    await click("Finish");
    expect(state.complete).toHaveBeenCalledOnce();
    expect(state.done).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("rejects a retained install action after revocation and allows a terminal-only regrant", async () => {
    setAccess(primaryId, false);
    await enterRemoteAgents();
    const install = button("Install").props.onClick;
    await act(async () => {
      setAccess(remoteId, false);
      install();
    });
    expect(state.open).not.toHaveBeenCalled();
    expect(button("Install").props.disabled).toBe(true);
    await act(async () => setAccess(remoteId, true));
    expect(button("Install").props.disabled).toBe(false);
    await act(async () => install());
    expect(state.open).toHaveBeenCalledExactlyOnceWith({
      environmentId: remoteId,
      input: {
        threadId: "onboarding-agent-setup",
        terminalId: expect.any(String),
        cwd: "/fixtures/paired-remote",
        providerInstanceId: missingClaude.instanceId,
      },
    });
    expect(state.write).toHaveBeenCalledExactlyOnceWith({
      environmentId: remoteId,
      input: {
        threadId: "onboarding-agent-setup",
        terminalId: state.open.mock.calls[0]![0].input.terminalId,
        data: "curl -fsSL https://claude.ai/install.sh | bash",
      },
    });
    expect(hasViewport()).toBe(true);
    await click("Close");
    expect(state.close).toHaveBeenCalledExactlyOnceWith({
      environmentId: remoteId,
      input: {
        threadId: "onboarding-agent-setup",
        terminalId: state.open.mock.calls[0]![0].input.terminalId,
        deleteHistory: true,
      },
    });
  });

  it("pretypes the selected provider's sign-in command without executing it", async () => {
    setAccess(primaryId, false);
    await enterRemoteAgents();
    await click("Sign in");
    expect(state.open).toHaveBeenCalledExactlyOnceWith({
      environmentId: remoteId,
      input: {
        threadId: "onboarding-agent-setup",
        terminalId: expect.any(String),
        cwd: "/fixtures/paired-remote",
        providerInstanceId: signedOutCodex.instanceId,
      },
    });
    expect(state.write).toHaveBeenCalledExactlyOnceWith({
      environmentId: remoteId,
      input: {
        threadId: "onboarding-agent-setup",
        terminalId: state.open.mock.calls[0]![0].input.terminalId,
        data: "/opt/codex-work login",
      },
    });
    expect(text(renderer!.root)).toContain("Review the command, then press Enter to run it.");
  });

  it("does not direct someone to a missing Sign in button while checking or after a failed check", async () => {
    await enterRemoteAgents();
    await click("Install");
    const installed = { ...missingClaude, installed: true };
    const providers = state.providers.get(remoteId)!;
    await act(async () =>
      state.registry!.set(providers, [{ ...installed, status: "warning", refreshing: true }]),
    );
    expect(button("Sign in")).toBeUndefined();
    expect.soft(text(renderer!.root)).not.toContain("Choose Sign in");
    const message = "Claude Code 1.0.100 is too old for SSHCode. Update it.";
    await act(async () => state.registry!.set(providers, [{ ...installed, message }]));
    expect(button("Sign in")).toBeUndefined();
    expect(text(renderer!.root)).toContain(message);
    expect(text(renderer!.root)).not.toContain("Choose Sign in");
  });

  it("notices an install and sign-in in another terminal when the user returns to setup", async () => {
    const providers = state.providers.get(remoteId)!;
    state.registry!.set(providers, [missingClaude]);
    await enterRemoteAgents();
    expect(button("Install")).toBeDefined();

    const installed = {
      ...missingClaude,
      installed: true,
      auth: { status: "unauthenticated" as const },
    };
    const ready = {
      ...installed,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
    };
    let current: ServerProvider = installed;
    state.refresh.mockImplementation(async ({ environmentId, input }) => {
      if (environmentId === remoteId && input.instanceId === missingClaude.instanceId) {
        state.registry!.set(providers, [current]);
      }
      return AsyncResult.success(undefined);
    });
    const returnToSetup = () => act(async () => void window.dispatchEvent(new Event("focus")));
    await returnToSetup();
    expect(button("Sign in")).toBeDefined();
    current = ready;
    await returnToSetup();
    expect(text(renderer!.root)).toContain("Ready");
    state.refresh.mockClear();
    await returnToSetup();
    expect(state.refresh).not.toHaveBeenCalled();
    expect(state.open).not.toHaveBeenCalled();
  });

  it("notices an install while its terminal is open and offers the sign-in that comes next", async () => {
    vi.useFakeTimers();
    try {
      await enterRemoteAgents();
      await click("Install");
      expect(button("Install").props.disabled).toBe(true);
      state.refresh.mockClear();
      await act(async () => void vi.advanceTimersByTime(5_000));
      expect(state.refresh).toHaveBeenCalledExactlyOnceWith({
        environmentId: remoteId,
        input: { instanceId: missingClaude.instanceId },
      });

      const signedOut = {
        ...missingClaude,
        installed: true,
        auth: { status: "unauthenticated" as const },
      };
      await act(async () => state.registry!.set(state.providers.get(remoteId)!, [signedOut]));
      expect(text(renderer!.root)).toContain("Installed. Choose Sign in above.");
      state.write.mockClear();
      await click("Sign in");
      expect(state.write.mock.calls[0]![0].input.data).toBe("claude auth login");
      expect(text(renderer!.root)).toContain("Review the command, then press Enter to run it.");

      const ready = {
        ...signedOut,
        status: "ready" as const,
        auth: { status: "authenticated" as const },
      };
      await act(async () => state.registry!.set(state.providers.get(remoteId)!, [ready]));
      expect(text(renderer!.root)).toContain("Signed in and ready to code.");
      state.refresh.mockClear();
      await act(async () => void vi.advanceTimersByTime(60_000));
      expect(state.refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a second account sign in while the first one's terminal stays open", async () => {
    const second: ServerProvider = {
      ...signedOutCodex,
      displayName: "Codex Private",
      instanceId: ProviderInstanceId.make("codex-private"),
    };
    const config = state.registry!.get(state.configs.get(remoteId)!);
    const instances = config.settings.providerInstances;
    state.configs.set(
      remoteId,
      Atom.make<SetupConfig>({
        ...config,
        settings: {
          ...config.settings,
          providerInstances: {
            ...instances,
            [second.instanceId]: instances[signedOutCodex.instanceId]!,
          },
        },
      }),
    );
    state.registry!.set(state.providers.get(remoteId)!, [missingClaude, signedOutCodex, second]);
    await enterRemoteAgents();
    const signIns = () =>
      renderer!.root.findAllByType("button").filter((node) => text(node) === "Sign in");
    expect(signIns()).toHaveLength(2);
    await act(async () => signIns()[0]!.props.onClick());
    expect(signIns().map((node) => node.props.disabled)).toEqual([true, false]);
    await act(async () => signIns()[1]!.props.onClick());
    expect(state.open.mock.calls.map(([request]) => request.input.providerInstanceId)).toEqual([
      signedOutCodex.instanceId,
      second.instanceId,
    ]);
    // Opening the second does not end what the first is running.
    expect(state.close).not.toHaveBeenCalled();
    expect(signIns().map((node) => node.props.disabled)).toEqual([true, true]);
    const viewports = () =>
      renderer!.root.findAllByProps({ "data-terminal-viewport": true }).length;
    expect(viewports()).toBe(2);
    expect(text(renderer!.root)).toContain("Codex Private: Review the command");

    const [first] = state.open.mock.calls[0]!;
    const closes = renderer!.root.findAllByType("button").filter((node) => text(node) === "Close");
    await act(async () => closes[1]!.props.onClick());
    expect(state.close).toHaveBeenCalledExactlyOnceWith({
      environmentId: remoteId,
      input: {
        threadId: first.input.threadId,
        terminalId: first.input.terminalId,
        deleteHistory: true,
      },
    });
    expect(viewports()).toBe(1);
    expect(signIns().map((node) => node.props.disabled)).toEqual([false, true]);
    expect(text(renderer!.root)).not.toContain("Codex Private: Review the command");
  });

  it("signs in to Codex through the terminal where the in-app ChatGPT sign-in is refused", async () => {
    // A fresh install has not chosen how Codex is set up.
    state.configs.set(
      remoteId,
      Atom.make<SetupConfig>({
        cwd: "/fixtures/paired-remote",
        settings: DEFAULT_SERVER_SETTINGS,
        environment: { platform: { os: "darwin" } },
        keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      }),
    );
    await enterRemoteAgents();
    expect(text(renderer!.root)).toContain("In-app ChatGPT sign-in");
    await act(async () => renderer!.unmount());

    state.access = "not-owner";
    await enterRemoteAgents();
    expect(text(renderer!.root)).not.toContain("In-app ChatGPT sign-in");
    await click("Sign in");
    expect(state.write.mock.calls[0]![0].input.data).toBe("codex login");
  });

  it("checks access when a queued retry starts and recovers after regrant", async () => {
    state.open.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Could not open"))));
    await enterRemoteAgents();
    await click("Install");
    const closing = deferred<CommandResult>();
    state.close.mockReturnValueOnce(closing.promise);
    await click("Try again");
    expect(state.close).toHaveBeenCalledOnce();
    expect(state.open).toHaveBeenCalledOnce();
    await act(async () => {
      setAccess(remoteId, false);
      closing.resolve(AsyncResult.success(undefined));
    });
    expect(state.open).toHaveBeenCalledOnce();
    expect(button("Try again").props.disabled).toBe(true);
    expect(state.write).not.toHaveBeenCalled();
    await act(async () => setAccess(remoteId, true));
    await click("Try again");
    expect(state.open).toHaveBeenCalledTimes(2);
    expect(state.write).toHaveBeenCalledOnce();
    expect(hasViewport()).toBe(true);
  });

  it("keeps an accepted terminal visible without pretyping when access is revoked during open", async () => {
    const opening = deferred<CommandResult>();
    state.open.mockReturnValueOnce(opening.promise);
    await enterRemoteAgents();
    await click("Install");
    await act(async () => {
      setAccess(remoteId, false);
      opening.resolve(AsyncResult.success(undefined));
    });
    expect(state.write).not.toHaveBeenCalled();
    expect(state.close).not.toHaveBeenCalled();
    expect(hasViewport()).toBe(true);
    expect(text(renderer!.root)).toContain("This connection cannot control terminals.");
    await act(async () => setAccess(remoteId, true));
    expect(state.open).toHaveBeenCalledOnce();
    expect(state.write).not.toHaveBeenCalled();
    expect(text(renderer!.root)).toContain(
      "Run curl -fsSL https://claude.ai/install.sh | bash in this",
    );
    await act(async () => setAccess(remoteId, false));
    await click("Close");
    expect(hasViewport()).toBe(false);
    expect(state.close).not.toHaveBeenCalled();
    await click("Continue");
    expect(text(renderer!.root)).toContain("Import your projects");
  });

  it("settles accepted pretyping locally after revocation without closing the PTY", async () => {
    const writing = deferred<CommandResult>();
    state.write.mockReturnValueOnce(writing.promise);
    await enterRemoteAgents();
    await click("Sign in");
    await act(async () => {
      setAccess(remoteId, false);
      writing.resolve(AsyncResult.success(undefined));
    });
    expect(state.open).toHaveBeenCalledOnce();
    expect(state.write).toHaveBeenCalledOnce();
    expect(hasViewport()).toBe(true);
    await act(async () => setAccess(remoteId, true));
    expect(text(renderer!.root)).toContain("Review the command, then press Enter to run it.");
    expect(state.open).toHaveBeenCalledOnce();
    expect(state.write).toHaveBeenCalledOnce();
    await act(async () => setAccess(remoteId, false));
    await click("Close");
    expect(state.close).not.toHaveBeenCalled();
  });

  it("rechecks the original environment when cleanup runs after pending pretyping", async () => {
    const writing = deferred<CommandResult>();
    state.write.mockReturnValueOnce(writing.promise);
    await enterRemoteAgents();
    await click("Install");
    await click("Back");
    expect(state.close).not.toHaveBeenCalled();
    await act(async () => {
      setAccess(remoteId, false);
      writing.resolve(AsyncResult.success(undefined));
    });
    expect(state.close).not.toHaveBeenCalled();
    expect(text(renderer!.root)).toContain("Connect your computers");
  });
});
