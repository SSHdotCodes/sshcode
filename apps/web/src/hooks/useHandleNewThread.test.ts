import { describe, expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

const testState = vi.hoisted(() => {
  const focusAtEnd = vi.fn();
  let completeProjectFileRead: (value: null) => void = () => undefined;
  let projectFileRead = Promise.resolve<null>(null);
  let projectRemoved = false;
  let targetSettings = {
    defaultThreadEnvMode: "local" as "local" | "worktree",
    newWorktreesStartFromOrigin: false,
    defaultModelSelection: null,
    defaultRuntimeMode: "full-access" as RuntimeMode,
  };
  let storedDraft: {
    readonly draftId: string;
    readonly environmentId: string;
    readonly promotedTo: null;
    readonly threadId: string;
  } | null = null;
  const router = {
    state: {
      location: { href: "/" },
      matches: [{ params: {} as { draftId?: string } }],
    },
    navigate: vi.fn(async (request: { readonly params: { readonly draftId: string } }) => {
      router.state.location.href = `/draft/${request.params.draftId}`;
    }),
  };
  const draftStore = {
    getComposerDraft: vi.fn(() => ({})),
    getDraftSessionByLogicalProjectKey: vi.fn(() => storedDraft),
    getDraftSession: vi.fn((id: string) => (storedDraft?.draftId === id ? storedDraft : null)),
    getDraftThread: vi.fn(() => null),
    applyStickyState: vi.fn(),
    setDraftThreadContext: vi.fn(),
    setLogicalProjectDraftThreadId: vi.fn(),
    setModelSelection: vi.fn(),
  };

  return {
    focusAtEnd,
    releaseTyping: vi.fn(),
    completeProjectFileRead: (value: null) => completeProjectFileRead(value),
    draftStore,
    harnessDefaultsState: vi.fn(),
    newProjectsRoot: undefined as string | undefined,
    loadProjectThreadShells: vi.fn(async (): Promise<readonly object[]> => []),
    pickRuntimeMode: vi.fn(),
    updateSettings: vi.fn(),
    get projectFileRead() {
      return projectFileRead;
    },
    get projectRemoved() {
      return projectRemoved;
    },
    removeProject() {
      projectRemoved = true;
    },
    get targetSettings() {
      return targetSettings;
    },
    reset(
      nextStoredDraft: typeof storedDraft,
      workspaceDefaults = {
        envMode: "local" as "local" | "worktree",
        startFromOrigin: false,
      },
    ) {
      this.newProjectsRoot = undefined;
      this.loadProjectThreadShells.mockClear();
      storedDraft = nextStoredDraft;
      projectRemoved = false;
      targetSettings = {
        defaultThreadEnvMode: workspaceDefaults.envMode,
        newWorktreesStartFromOrigin: workspaceDefaults.startFromOrigin,
        defaultModelSelection: null,
        defaultRuntimeMode: "full-access",
      };
      router.state.location.href = "/";
      router.state.matches = [{ params: {} }];
      focusAtEnd.mockClear();
      router.navigate.mockClear();
      draftStore.setDraftThreadContext.mockClear();
      draftStore.setLogicalProjectDraftThreadId.mockClear();
      projectFileRead = new Promise<null>((resolve) => {
        completeProjectFileRead = resolve;
      });
    },
    router,
  };
});

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "primary-settings"
      ? { newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin }
      : new Map([
          [
            "environment-primary",
            {
              settings: {
                ...testState.targetSettings,
                newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin,
              },
            },
          ],
          [
            "environment-ssh",
            {
              environment: { capabilities: {} },
              shellAppOwnedSubagentOmission: true,
              newProjectsRoot: testState.newProjectsRoot,
              settings: testState.targetSettings,
            },
          ],
        ]),
}));
vi.mock("@t3tools/client-runtime/environment", () => ({
  scopedProjectKey: () => "remote-project",
  scopeProjectRef: (environmentId: string, projectId: string) => ({ environmentId, projectId }),
  scopeThreadRef: (environmentId: string, threadId: string) => ({ environmentId, threadId }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ executeAtomQuery: vi.fn() }));
vi.mock("@t3tools/shared/projectSettings", async (original) => ({
  // No provider catalog here, so the saved default passes through unchanged.
  resolveNewChatModelSelection: (input: { fallbackSelection: unknown }) =>
    input.fallbackSelection ?? null,
  // Environment settings pass through; the tests set project fields on the
  // project record, which the hook still honors until the server folds them.
  // With a file argument the env mode resolves like the real chain.
  resolveProjectSettings: (
    settings: Record<string, unknown>,
    _projectId: unknown,
    _project: unknown,
    projectFile?: { defaultThreadEnvMode?: "local" | "worktree" } | null,
  ) => ({
    settings:
      projectFile === undefined
        ? settings
        : {
            ...settings,
            defaultThreadEnvMode:
              settings.defaultThreadEnvMode ?? projectFile?.defaultThreadEnvMode ?? "local",
          },
    sources: { defaultModelSelection: "environment", defaultThreadEnvMode: "environment" },
    overrides: {},
  }),
  resolveNewThreadEnvMode: (await original<typeof import("@t3tools/shared/projectSettings")>())
    .resolveNewThreadEnvMode,
}));
vi.mock("@tanstack/react-router", () => ({
  useParams: () => null,
  useRouter: () => testState.router,
}));
vi.mock("react", () => ({
  useCallback: <T>(callback: T) => callback,
  useMemo: <T>(factory: () => T) => factory(),
}));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("../composerHandleContext", () => ({
  useComposerHandleContext: () => ({ current: { focusAtEnd: testState.focusAtEnd } }),
}));
vi.mock("../components/Sidebar.logic", () => ({ orderItemsByPreferredIds: () => [] }));
vi.mock("../composerDraftStore", () => {
  const useComposerDraftStore = Object.assign(() => null, {
    getState: () => testState.draftStore,
  });
  return {
    composerDraftHasUserContent: () => false,
    markPromotedDraftThreadByRef: vi.fn(),
    useComposerDraftStore,
  };
});
vi.mock("../lib/chatThreadActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/chatThreadActions")>()),
  hasExplicitComposerModelSelection: () => false,
  resolveNewThreadModelSelectionOverride: () => null,
}));
vi.mock("../lib/carryTyping", () => ({ carryTypingToNextField: () => testState.releaseTyping }));
vi.mock("../lib/t3ProjectFileDefaults", () => ({
  readT3ProjectFile: () => testState.projectFileRead,
}));
vi.mock("../lib/utils", () => ({
  newDraftId: () => "draft-delayed",
  newThreadId: () => "thread-delayed",
}));
// The catalog is not part of this hook's tests; the resolver above ignores the rerouter.
vi.mock("../modelRouteMemory", () => ({ rerouteStickyModel: () => () => null }));
vi.mock("../logicalProject", () => ({
  deriveLogicalProjectKeyFromSettings: () => "remote-project",
  getProjectOrderKey: () => "remote-project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../state/entities", () => {
  const project = {
    id: "project-remote",
    environmentId: "environment-ssh",
    workspaceRoot: "/remote/project",
    defaultThreadEnvMode: null,
    defaultModelSelection: null,
  };
  return {
    readProject: () => (testState.projectRemoved ? null : project),
    readProjects: () => (testState.projectRemoved ? [] : [project]),
    readThreadShell: () => null,
    readThreadShells: () => [],
    loadProjectThreadShells: testState.loadProjectThreadShells,
    useProjects: () => [],
    useThread: () => null,
  };
});
vi.mock("../state/server", () => ({
  environmentServerConfigsAtom: {},
  primaryServerSettingsAtom: "primary-settings",
  serverEnvironment: {
    harnessDefaultsState: testState.harnessDefaultsState,
    updateSettings: testState.updateSettings,
  },
}));
vi.mock("../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../state/threads", () => ({
  threadEnvironment: { setRuntimeMode: testState.pickRuntimeMode },
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: unknown) => command,
}));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../uiStateStore", () => ({
  legacyProjectCwdPreferenceKey: () => "remote-project",
  useUiStateStore: () => [],
}));
vi.mock("./useSettings", () => ({ useClientSettings: () => ({}) }));

import { readHarnessDefaults, useNewThreadHandler } from "./useHandleNewThread";
import { usePickChatRuntimeMode } from "./usePickChatRuntimeMode";

describe("readHarnessDefaults", () => {
  const environmentId = EnvironmentId.make("environment-ssh");

  it.each([
    ["an interruption", Cause.interrupt()],
    ["a typed error", Cause.fail(new Error("Unavailable"))],
    ["a defect", Cause.die(new Error("Invalid response"))],
  ] as const)("falls back to null when the subscription holds %s", async (_, cause) => {
    testState.harnessDefaultsState.mockReturnValueOnce(Atom.make(AsyncResult.failure(cause)));
    await expect(readHarnessDefaults(environmentId)).resolves.toBeNull();
  });

  it("uses the current defaults while the subscription waits for an update", async () => {
    const defaults = { harnesses: {} };
    testState.harnessDefaultsState.mockReturnValueOnce(
      Atom.make(AsyncResult.success(defaults, { waiting: true })),
    );
    await expect(readHarnessDefaults(environmentId)).resolves.toEqual(defaults);
  });

  it("falls back after three seconds without a snapshot", async () => {
    vi.useFakeTimers();
    try {
      testState.harnessDefaultsState.mockReturnValueOnce(Atom.make(AsyncResult.initial()));
      const pending = readHarnessDefaults(environmentId);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each([true, false])(
  "refocuses the open empty draft (has project mapping: %s)",
  async (mapped) => {
    const draft = {
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      logicalProjectKey: "remote-project",
      promotedTo: null,
      threadId: "thread-existing",
    };
    testState.reset(draft);
    if (!mapped) testState.draftStore.getDraftSessionByLogicalProjectKey.mockReturnValueOnce(null);
    testState.router.state.location.href = `/draft/${draft.draftId}`;
    testState.router.state.matches = [{ params: { draftId: draft.draftId } }];
    const opened = await useNewThreadHandler()({
      environmentId: EnvironmentId.make(draft.environmentId),
      projectId: ProjectId.make("project-remote"),
    });
    expect(opened?.draftId).toBe(draft.draftId);
    expect(testState.focusAtEnd).toHaveBeenCalledOnce();
    expect(testState.router.navigate).not.toHaveBeenCalled();
    expect(testState.draftStore.setDraftThreadContext).not.toHaveBeenCalled();
  },
);

describe("preparing the next new chat", () => {
  const projectRef = {
    environmentId: EnvironmentId.make("environment-ssh"),
    projectId: ProjectId.make("project-remote"),
  };

  it("opens a local draft without waiting for omitted subagents on the other computer", async () => {
    testState.reset(null);
    await useNewThreadHandler()(projectRef);
    expect(testState.router.navigate).toHaveBeenCalledOnce();
    expect(testState.loadProjectThreadShells).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "checks for earlier work only for the first-chat exception (has work: %s)",
    async (hasWork) => {
      testState.reset(null, { envMode: "worktree", startFromOrigin: false });
      testState.newProjectsRoot = "/remote";
      testState.loadProjectThreadShells.mockResolvedValueOnce(hasWork ? [{}] : []);
      await useNewThreadHandler()(projectRef);
      expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
        "remote-project",
        projectRef,
        "draft-delayed",
        expect.objectContaining({ envMode: hasWork ? "worktree" : "local" }),
      );
    },
  );

  it("stores an empty draft without opening it", async () => {
    testState.reset(null);
    const pending = useNewThreadHandler()(projectRef, { prepareOnly: true });
    testState.completeProjectFileRead(null);
    await expect(pending).resolves.toEqual({
      draftId: "draft-delayed",
      threadId: "thread-delayed",
    });
    expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledOnce();
    expect(testState.router.navigate).not.toHaveBeenCalled();
  });

  it("leaves the project's empty draft as it is", async () => {
    testState.reset({
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-existing",
    });
    const prepared = await useNewThreadHandler()(projectRef, { prepareOnly: true });
    expect(prepared?.draftId).toBe("draft-existing");
    expect(testState.draftStore.setLogicalProjectDraftThreadId).not.toHaveBeenCalled();
    expect(testState.router.navigate).not.toHaveBeenCalled();
  });

  it("does nothing for a project that was removed", async () => {
    testState.reset(null);
    testState.removeProject();
    await expect(useNewThreadHandler()(projectRef, { prepareOnly: true })).resolves.toBeNull();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).not.toHaveBeenCalled();
  });
});

it.skipIf(DEFAULT_RUNTIME_MODE === "full-access")(
  "starts Mac chats with the build default, then the last mode chosen in a chat",
  async () => {
    const projectRef = {
      environmentId: EnvironmentId.make("environment-ssh"),
      projectId: ProjectId.make("project-remote"),
    };
    let saved = DEFAULT_SERVER_SETTINGS;
    testState.pickRuntimeMode.mockResolvedValue(AsyncResult.success(undefined));
    testState.updateSettings.mockImplementation(async ({ input }) => {
      saved = applyServerSettingsPatch(saved, input.patch);
      return AsyncResult.success(saved);
    });
    const openChat = async (mode: RuntimeMode) => {
      testState.reset(null);
      testState.targetSettings.defaultRuntimeMode = saved.defaultRuntimeMode;
      const pendingOpen = useNewThreadHandler()(projectRef);
      testState.completeProjectFileRead(null);
      const opened = await pendingOpen;
      expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
        "remote-project",
        projectRef,
        opened!.draftId,
        expect.objectContaining({ runtimeMode: mode }),
      );
    };
    await openChat(DEFAULT_SERVER_SETTINGS.defaultRuntimeMode);
    const pickMode = usePickChatRuntimeMode();
    const threadId = ThreadId.make("thread");
    await pickMode({ ...projectRef, threadId, mode: "full-access" });
    await openChat("full-access");
    await pickMode({ ...projectRef, threadId, mode: "auto" });
    await openChat("auto");
  },
);

it.skipIf(DEFAULT_RUNTIME_MODE !== "full-access")(
  "keeps Mac permission picks local to the chat on the Full access build",
  async () => {
    const projectRef = {
      environmentId: EnvironmentId.make("environment-ssh"),
      projectId: ProjectId.make("project-remote"),
    };
    const original = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultRuntimeMode: "approval-required",
      projectSettingsOverrides: {
        [projectRef.projectId]: { defaultRuntimeMode: "auto-accept-edits" },
      },
    });
    let saved = original;
    testState.pickRuntimeMode.mockClear().mockResolvedValue(AsyncResult.success(undefined));
    testState.updateSettings.mockReset().mockImplementation(async ({ input }) => {
      saved = applyServerSettingsPatch(saved, input.patch);
      return AsyncResult.success(saved);
    });
    const pickMode = usePickChatRuntimeMode();
    const threadId = ThreadId.make("thread");
    for (const mode of ["approval-required", "auto-accept-edits", "auto", "full-access"] as const) {
      await pickMode({ ...projectRef, threadId, mode });
      expect(testState.pickRuntimeMode).toHaveBeenLastCalledWith({
        environmentId: projectRef.environmentId,
        input: { threadId, runtimeMode: mode },
      });
      await pickMode({ ...projectRef, threadId: null, mode });
      expect(saved.defaultRuntimeMode).toBe(original.defaultRuntimeMode);
      expect(saved.projectSettingsOverrides).toEqual(original.projectSettingsOverrides);
    }
    expect(testState.updateSettings).not.toHaveBeenCalled();
  },
);

describe.each([
  ["new", null],
  [
    "reusable",
    {
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-existing",
    },
  ],
])("useNewThreadHandler with a %s draft", (_, draft) => {
  it.each(["approval-required", "auto-accept-edits", "auto", "full-access"] as const)(
    "uses the target environment's %s permissions for new threads",
    async (runtimeMode) => {
      testState.reset(draft);
      testState.targetSettings.defaultRuntimeMode = runtimeMode;
      const projectRef = {
        environmentId: "environment-ssh",
        projectId: "project-remote",
      } as never;
      const pendingOpen = useNewThreadHandler()(projectRef);
      testState.completeProjectFileRead(null);
      const opened = await pendingOpen;

      expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
        "remote-project",
        projectRef,
        opened!.draftId,
        expect.objectContaining({ runtimeMode }),
      );
    },
  );

  it("mints a fresh home draft even when another WebView's empty draft is still stored", async () => {
    testState.reset(draft);
    const pendingOpen = useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { replace: true, fresh: true },
    );
    testState.completeProjectFileRead(null);
    await expect(pendingOpen).resolves.toEqual({
      draftId: "draft-delayed",
      threadId: "thread-delayed",
    });
    expect(testState.draftStore.setDraftThreadContext).not.toHaveBeenCalled();
  });

  it("abandons a delayed draft open when the user navigates elsewhere", async () => {
    testState.reset(draft);
    const openThread = useNewThreadHandler();
    const pendingOpen = openThread(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { replace: true },
    );

    testState.router.state.location.href = "/usage";
    testState.completeProjectFileRead(null);
    await pendingOpen;

    expect(testState.router.state.location.href).toBe("/usage");
    expect(testState.router.navigate).not.toHaveBeenCalled();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).not.toHaveBeenCalled();
  });

  it("abandons a delayed draft open when the project is removed meanwhile", async () => {
    testState.reset(draft);
    const pendingOpen = useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { replace: true },
    );

    testState.removeProject();
    testState.completeProjectFileRead(null);

    await expect(pendingOpen).resolves.toBeNull();
    expect(testState.router.navigate).not.toHaveBeenCalled();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "uses the target environment's start-from-origin default of %s",
    async (startFromOrigin) => {
      testState.reset(draft, { envMode: "worktree", startFromOrigin });
      const openThread = useNewThreadHandler();
      const projectRef = {
        environmentId: "environment-ssh",
        projectId: "project-remote",
      } as never;
      const pendingOpen = openThread(projectRef);

      testState.completeProjectFileRead(null);
      const opened = await pendingOpen;

      expect(opened).toEqual({
        draftId: draft?.draftId ?? "draft-delayed",
        threadId: draft?.threadId ?? "thread-delayed",
      });
      expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
        "remote-project",
        projectRef,
        opened!.draftId,
        expect.objectContaining({ envMode: "worktree", startFromOrigin }),
      );
      if (draft) {
        expect(testState.draftStore.setDraftThreadContext).toHaveBeenCalledWith(
          draft.draftId,
          expect.objectContaining({ envMode: "worktree", startFromOrigin }),
        );
      }
    },
  );

  it.each([true, false])(
    "preserves an explicit start-from-origin choice of %s",
    async (startFromOrigin) => {
      testState.reset(draft, { envMode: "worktree", startFromOrigin: !startFromOrigin });
      const openThread = useNewThreadHandler();
      const projectRef = {
        environmentId: "environment-ssh",
        projectId: "project-remote",
      } as never;

      const opened = await openThread(projectRef, { envMode: "worktree", startFromOrigin });

      expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
        "remote-project",
        projectRef,
        opened!.draftId,
        expect.objectContaining({ envMode: "worktree", startFromOrigin }),
      );
    },
  );
});
