import { RegistryContext } from "@effect/atom-react";
import type {
  DeleteProjectInput,
  UpdateProjectInput,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ResolvedKeybindingsConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../ui/toast";
import type { Project } from "../../types";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const state = vi.hoisted(() => ({
  registry: null as AtomRegistry.AtomRegistry | null,
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  providers: null as Atom.Atom<ReadonlyArray<ServerProvider>> | null,
  config: null as Atom.Atom<{ keybindings: ResolvedKeybindingsConfig }> | null,
  projects: [] as Project[],
  update:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: UpdateProjectInput;
      }) => Promise<AsyncResult.AsyncResult<void, Error>>
    >(),
  delete:
    vi.fn<
      (request: {
        environmentId: EnvironmentId;
        input: DeleteProjectInput;
      }) => Promise<AsyncResult.AsyncResult<void, Error>>
    >(),
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  hideNames: false,
  updateSettings: vi.fn(),
  upsertKeybinding: vi.fn(),
  removeKeybinding: vi.fn(),
  updateClientSettings: vi.fn(),
  settleDrafts: vi.fn(),
  copy: vi.fn(),
  navigate: vi.fn(),
  location: { pathname: "/settings/projects", search: {} as { project?: string } },
}));

vi.mock("~/connection/runtime", () => ({ connectionAtomRuntime: undefined }));
vi.mock("@t3tools/client-runtime/state/session", () => ({
  createEnvironmentSessionAtoms: () => ({
    sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
  }),
}));
vi.mock("~/rpc/atomRegistry", () => ({
  get appAtomRegistry() {
    return state.registry;
  },
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments }),
  usePrimaryEnvironmentId: () => primaryId,
}));
vi.mock("~/state/entities", () => ({
  useProjects: () => state.projects,
  useThreadShells: () => [],
  waitForProjectRemoval: async () => true,
}));
vi.mock("~/state/projects", () => ({
  projectEnvironment: { update: "update", delete: "delete" },
}));
vi.mock("~/state/server", () => ({
  EMPTY_SERVER_PROVIDERS: [],
  serverEnvironment: {
    providersValueAtom: () => state.providers!,
    configValueAtom: () => state.config!,
    updateSettings: "updateSettings",
    upsertKeybinding: "upsertKeybinding",
    removeKeybinding: "removeKeybinding",
  },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (
    command: "update" | "delete" | "updateSettings" | "upsertKeybinding" | "removeKeybinding",
  ) => state[command],
}));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) => {
    const settings = { ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: state.hideNames };
    return select ? select(settings) : settings;
  },
  useClientSettingsHydrated: () => true,
  getClientSettings: () => ({
    ...DEFAULT_CLIENT_SETTINGS,
    screenRecordingPrivacy: state.hideNames,
  }),
  clientSettingsHydrated: () => true,
  useUpdateClientSettings: () => state.updateClientSettings,
  usePrimarySettings: () => DEFAULT_SERVER_SETTINGS,
  useEnvironmentSettings: () => DEFAULT_SERVER_SETTINGS,
}));
vi.mock("~/hooks/useT3ProjectFileScripts", () => ({
  useT3ProjectFileState: () => ({
    status: "valid",
    file: null,
    scripts: [{ name: "Imported", command: "vp test" }],
  }),
}));
vi.mock("~/hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: state.copy }),
}));
vi.mock("~/localApi", () => ({ readLocalApi: () => ({ dialogs: { confirm: state.confirm } }) }));
vi.mock("~/lib/settleRemovedProjectDrafts", () => ({
  settleRemovedProjectDrafts: state.settleDrafts,
}));
vi.mock("~/env", () => ({ isElectron: true }));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useRouter: () => ({
    get state() {
      return { location: state.location };
    },
  }),
  useLocation: () => "/settings/projects",
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: (value: unknown) => value,
}));
vi.mock("../ui/button", () => ({ Button: "button" }));
vi.mock("../ui/input", () => ({ Input: "input" }));
vi.mock("../ui/switch", () => ({ Switch: "input" }));
vi.mock("../ui/select", () => ({
  Select: "select",
  SelectItem: "option",
  SelectPopup: "div",
  SelectTrigger: "button",
  SelectValue: "span",
}));
vi.mock("../ui/menu", () => ({
  Menu: "div",
  MenuGroup: "div",
  MenuGroupLabel: "div",
  MenuItem: "button",
  MenuPopup: "div",
  MenuSeparator: "hr",
  MenuTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, {}, children),
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: "div",
  TooltipPopup: "span",
  TooltipTrigger: ({ render }: { render: ReactNode }) => render,
}));
vi.mock("./settingsLayout", () => ({
  SETTINGS_PICKER_TRIGGER_CLASSNAME: "",
  SettingsPageContainer: "div",
  SettingsSection: ({
    children,
    headerAction,
  }: {
    children: ReactNode;
    headerAction?: ReactNode;
  }) => (
    <section>
      {headerAction}
      {children}
    </section>
  ),
  SettingsRow: ({
    title,
    description,
    control,
    resetAction,
  }: {
    title?: ReactNode;
    description?: ReactNode;
    control?: ReactNode;
    resetAction?: ReactNode;
  }) => (
    <div data-row-title={typeof title === "string" ? title : undefined}>
      {description ? <span data-row-description>{description}</span> : null}
      {resetAction}
      {control}
    </div>
  ),
  SettingResetButton: ({
    label,
    ...props
  }: {
    label: string;
    disabled?: boolean;
    onClick: () => void;
  }) => <button {...props} aria-label={`Reset ${label} to default`} />,
}));
vi.mock("./ProjectDefaultsSettings", () => ({ ProjectDefaultsSettings: () => null }));
vi.mock("./ProjectActionsSettings", () => ({ ProjectActionsSettings: () => null }));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../chat/ProviderModelPicker", () => ({ ProviderModelPicker: "model-picker" }));
vi.mock("../chat/TraitsPicker", () => ({ TraitsPicker: "traits-picker" }));
vi.mock("./ProjectFaviconPickerDialog", () => ({
  canPickExternalProjectFavicon: () => false,
  ProjectFaviconPickerDialog: "favicon-picker",
}));
vi.mock("./ProjectIconPickerDialog", () => ({ ProjectIconPickerDialog: "icon-picker" }));
vi.mock("../projectScriptEditor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projectScriptEditor")>()),
  ProjectScriptEditorDialog: "script-editor",
}));

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { ProjectFaviconPickerDialog } from "./ProjectFaviconPickerDialog";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const instanceId = ProviderInstanceId.make("codex");
const environments = [primaryId, remoteId].map((environmentId) => ({
  environmentId,
  label: environmentId,
  connection: { phase: "connected" },
  serverConfig: { keybindings: DEFAULT_RESOLVED_KEYBINDINGS },
}));
const session = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  scopes,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  },
});
const writable = () => AsyncResult.success(session([AuthOrchestrationOperateScope]));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  state.hideNames = false;
  state.registry = AtomRegistry.make();
  state.sessions.clear();
  for (const id of [primaryId, remoteId])
    state.sessions.set(id, Atom.make<SessionResult>(writable()).pipe(Atom.keepAlive));
  state.projects = [primaryId, remoteId].map((environmentId) => ({
    id: ProjectId.make(`project-${environmentId}`),
    environmentId,
    title: "Shared repo",
    workspaceRoot: `/work/${environmentId}`,
    repositoryIdentity: {
      canonicalKey: "github.com/example/shared-repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    },
    defaultModelSelection: { instanceId, model: "gpt-5-codex" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  }));
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ]);
  state.config = Atom.make({ keybindings: DEFAULT_RESOLVED_KEYBINDINGS });
  state.update.mockImplementation(async ({ environmentId, input }) => {
    const { projectId, ...updates } = input;
    const patch = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    ) as Partial<Project>;
    state.projects = state.projects.map((project) =>
      project.environmentId === environmentId && project.id === projectId
        ? { ...project, ...patch }
        : project,
    );
    return AsyncResult.success(undefined);
  });
  state.delete.mockResolvedValue(AsyncResult.success(undefined));
  state.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
  state.confirm.mockResolvedValue(true);
  state.hideNames = false;
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  state.registry?.dispose();
  vi.unstubAllGlobals();
});

function group() {
  return buildSidebarProjectSnapshots({
    projects: state.projects,
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: primaryId,
    resolveEnvironmentLabel: (id) => id,
  })[0]!;
}

async function mountPanel() {
  await act(() => {
    renderer = create(
      <RegistryContext.Provider value={state.registry!}>
        <ProjectSettingsPanel projectKey={group().projectKey} />
      </RegistryContext.Provider>,
    );
  });
  return renderer!.root;
}

function button(label: string) {
  return renderer!.root.findAllByType("button").find((node) => node.children.includes(label))!;
}

async function grant(id: EnvironmentId, result: SessionResult) {
  await act(() => state.registry!.set(state.sessions.get(id)!, result));
}

describe("project settings permissions", () => {
  it("preflights every member before any shared field update", async () => {
    await grant(remoteId, AsyncResult.success(session([AuthSettingsWriteScope])));
    const root = await mountPanel();
    const name = root.findByProps({ "aria-label": "Project name" });

    await act(async () => {
      name.props.onChange();
      name.props.onBlur({ currentTarget: { value: "Renamed" } });
      root.findByType(ProjectFaviconPickerDialog).props.onSelect("/work/icon.png");
    });

    expect(state.update).not.toHaveBeenCalled();
    expect(state.projects.every((project) => project.title === "Shared repo")).toBe(true);
    expect(name.props.disabled).toBe(true);
    expect(button("Remove all entries").props.disabled).toBe(true);
  });

  it("updates every member when all have project access without settings access", async () => {
    const root = await mountPanel();
    await act(async () => {
      const name = root.findByProps({ "aria-label": "Project name" });
      name.props.onChange();
      name.props.onBlur({ currentTarget: { value: "Renamed" } });
    });
    expect(state.update.mock.calls.map(([request]) => request.environmentId)).toEqual([
      primaryId,
      remoteId,
    ]);
    expect(state.projects.map((project) => project.title)).toEqual(["Renamed", "Renamed"]);
  });

  it("shows the saved name again after an empty one was refused", async () => {
    const root = await mountPanel();
    const field = { value: " " };
    await act(async () => {
      const name = root.findByProps({ "aria-label": "Project name" });
      name.props.onChange();
      name.props.onBlur({ currentTarget: field });
    });
    expect(state.update).not.toHaveBeenCalled();
    expect(field.value).toBe("Shared repo");
  });

  it("stays in the name when Enter only picks a word in an input method", async () => {
    const root = await mountPanel();
    const name = root.findByProps({ "aria-label": "Project name" });
    const blur = vi.fn();
    const enter = (isComposing: boolean) =>
      name.props.onKeyDown({
        key: "Enter",
        nativeEvent: { isComposing },
        currentTarget: { blur },
      });
    enter(true);
    expect(blur).not.toHaveBeenCalled();
    enter(false);
    expect(blur).toHaveBeenCalledOnce();
  });

  it("stops before the next member if its grant is revoked during an earlier update", async () => {
    const firstUpdate = deferred<AsyncResult.Success<void>>();
    state.update.mockReturnValueOnce(firstUpdate.promise);
    const root = await mountPanel();
    await act(async () => {
      const name = root.findByProps({ "aria-label": "Project name" });
      name.props.onChange();
      name.props.onBlur({ currentTarget: { value: "Renamed" } });
    });
    expect(state.update).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      firstUpdate.resolve(AsyncResult.success(undefined));
      await firstUpdate.promise;
    });
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update.mock.calls[0]![0].environmentId).toBe(primaryId);
  });

  it("disables removal for a checkout whose project grant is missing", async () => {
    await grant(remoteId, AsyncResult.success(session([])));
    const root = await mountPanel();
    const denied = root.findByProps({ "aria-label": "Remove checkout /work/remote" });
    expect(denied.props.disabled).toBe(true);
    await act(async () => denied.props.onClick());
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.delete).not.toHaveBeenCalled();
    expect(root.findByProps({ "aria-label": "Remove checkout /work/primary" }).props.disabled).toBe(
      false,
    );
  });

  it("allows removing a writable checkout while denying removal of the mixed group", async () => {
    await grant(remoteId, AsyncResult.success(session([])));
    await mountPanel();
    await act(async () => button("Remove all entries").props.onClick());
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.delete).not.toHaveBeenCalled();
    await act(async () =>
      renderer!.root.findByProps({ "aria-label": "Remove checkout /work/primary" }).props.onClick(),
    );
    expect(state.delete).toHaveBeenCalledExactlyOnceWith({
      environmentId: primaryId,
      input: { projectId: state.projects[0]!.id, force: true },
    });
    // What was typed there can go on in the checkout on the other computer.
    expect(state.settleDrafts).toHaveBeenCalledOnce();
    const { removed, checkouts } = state.settleDrafts.mock.calls[0]![0];
    expect(removed.map(({ id }: Project) => id)).toEqual([state.projects[0]!.id]);
    expect(checkouts.map(({ id }: Project) => id)).toEqual(state.projects.map(({ id }) => id));
  });

  it("settles unsent texts only of what is gone when a later removal fails", async () => {
    state.delete.mockResolvedValueOnce(AsyncResult.success(undefined));
    state.delete.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Disconnected"))) as never,
    );
    await mountPanel();
    await act(async () => button("Remove all entries").props.onClick());
    expect(state.delete).toHaveBeenCalledTimes(2);
    expect(state.settleDrafts).toHaveBeenCalledOnce();
    expect(state.settleDrafts.mock.calls[0]![0].removed.map(({ id }: Project) => id)).toEqual([
      state.projects[0]!.id,
    ]);
  });

  it("names no project, folder or computer in the question while names are hidden", async () => {
    state.hideNames = true;
    const root = await mountPanel();
    const remove = root.findAll((node) =>
      String(node.props["aria-label"]).startsWith("Remove checkout "),
    )[0]!;
    await act(async () => remove.props.onClick());
    const question = state.confirm.mock.calls[0]![0];
    expect(question).toMatch(/^Remove checkout "Project [0-9a-z]{7}"/);
    expect(question).toMatch(/^Path: Folder [0-9a-z]{7}$/m);
    expect(question).toMatch(/^Computer: Computer [0-9a-z]{7}$/m);
    expect(state.delete.mock.calls[0]![0].input.projectId).toBe(state.projects[0]!.id);
  });

  it.each([
    { where: "on the removed project", project: undefined, leaves: true },
    { where: "on another project", project: "another", leaves: false },
  ])("goes home after a removal only from its page: $where", async ({ project, leaves }) => {
    state.location = { pathname: "/settings/projects", search: { project: group().projectKey } };
    const deletion = deferred<AsyncResult.Success<void>>();
    state.delete.mockReturnValueOnce(deletion.promise);
    await mountPanel();
    await act(async () => button("Remove all entries").props.onClick());
    if (project) state.location = { pathname: "/settings/projects", search: { project } };
    await act(async () => {
      deletion.resolve(AsyncResult.success(undefined));
      await deletion.promise;
    });
    expect(state.delete).toHaveBeenCalledTimes(2);
    expect(state.navigate.mock.calls).toEqual(leaves ? [[{ to: "/", replace: true }]] : []);
  });

  it("rechecks every removal target after confirmation before deleting or clearing drafts", async () => {
    const confirmed = deferred<boolean>();
    state.confirm.mockReturnValueOnce(confirmed.promise);
    await mountPanel();
    await act(async () => button("Remove all entries").props.onClick());
    expect(state.confirm).toHaveBeenCalledOnce();
    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      confirmed.resolve(true);
      await confirmed.promise;
    });
    expect(state.delete).not.toHaveBeenCalled();
    expect(state.settleDrafts.mock.calls.flatMap(([input]) => input.removed)).toEqual([]);
  });

  it("reacts to another member's revoked and restored grant and guards a stale handler", async () => {
    await grant(
      primaryId,
      AsyncResult.success(session([AuthOrchestrationOperateScope, AuthSettingsWriteScope])),
    );
    const root = await mountPanel();
    const name = () => root.findByProps({ "aria-label": "Project name" });
    const staleSave = name().props.onBlur;
    await act(async () => {
      state.registry!.set(state.sessions.get(remoteId)!, AsyncResult.success(session([])));
      name().props.onChange();
      staleSave({ currentTarget: { value: "Renamed" } });
    });
    expect(state.update).not.toHaveBeenCalled();
    expect(name().props.disabled).toBe(true);

    await grant(remoteId, writable());
    expect(name().props.disabled).toBe(false);
    await act(async () => {
      name().props.onChange();
      name().props.onBlur({ currentTarget: { value: "Renamed" } });
    });
    expect(state.projects.map((project) => project.title)).toEqual(["Renamed", "Renamed"]);
  });

  it.each([
    ["loading", () => AsyncResult.initial<AuthSessionState, Error>(), false],
    [
      "failed",
      () => AsyncResult.failure<AuthSessionState, Error>(Cause.fail(new Error("Disconnected"))),
      false,
    ],
    ["refreshing", () => AsyncResult.waiting(writable()), true],
  ] as const)(
    "uses the current grant while a member's session is %s",
    async (_state, result, allowed) => {
      await grant(remoteId, result());
      const root = await mountPanel();
      const name = root.findByProps({ "aria-label": "Project name" });
      expect(name.props.disabled).toBe(!allowed);
      await act(async () => {
        name.props.onChange();
        name.props.onBlur({ currentTarget: { value: "Renamed" } });
      });
      expect(state.update).toHaveBeenCalledTimes(allowed ? 2 : 0);
    },
  );

  it("starts the icon picker from the name the project's own icon is made of", async () => {
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    // Two checkouts named like their repository are listed under its full name.
    state.projects = state.projects.map((project) => ({
      ...project,
      title: "repo",
      repositoryIdentity: {
        ...project.repositoryIdentity!,
        name: "repo",
        displayName: "owner/repo",
      },
    }));
    const root = await mountPanel();
    await act(async () => {
      root.findByProps({ "aria-label": "Choose a project icon" }).props.onClick();
    });
    const picker = root.find((node) => String(node.type) === "icon-picker");
    expect(picker.props.projectName).toBe("repo");
  });

  it("hides the project name in the icon picker and hides favicon paths during screen recording privacy", async () => {
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    state.hideNames = true;
    state.projects = state.projects.map((project) => ({
      ...project,
      faviconPath: "assets/secret-logo.png",
    }));
    const root = await mountPanel();
    const iconRow = root.findByProps({ "data-row-title": "Project icon" });
    const description = iconRow.findByProps({ "data-row-description": true }).children.join("");
    expect(description).toBe("Custom image");
    expect(description).not.toContain("secret-logo");

    const chooseIcon = root.findByProps({ "aria-label": "Choose a project icon" });
    await act(async () => {
      chooseIcon.props.onClick();
    });
    const picker = root.find((node) => String(node.type) === "icon-picker");
    expect(picker.props.projectName).not.toContain("Shared repo");
    expect(picker.props.projectName).toMatch(/^Project /);
  });
});

it("reports a shared project name that only one computer confirmed", async () => {
  const add = vi.mocked(toastManager.add);
  const root = await mountPanel();
  add.mockClear();
  state.update
    .mockResolvedValueOnce(AsyncResult.success(undefined))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await act(async () => {
    const name = root.findByProps({ "aria-label": "Project name" });
    name.props.onChange();
    name.props.onBlur({ currentTarget: { value: "My work" } });
  });
  expect(state.update).toHaveBeenCalledTimes(2);
  expect(add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      title: "Save not confirmed",
      description: expect.stringMatching(/Check the setting on .*before trying again.*\nSaved on /),
      data: expect.objectContaining({ whenNamesHidden: expect.any(Object) }),
    }),
  );
});

it("warns after an unanswered removal instead of assuming every checkout stayed", async () => {
  const root = await mountPanel();
  const add = vi.mocked(toastManager.add);
  add.mockClear();
  state.delete.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await act(async () =>
    root.findByProps({ "aria-label": "Remove checkout /work/primary" }).props.onClick(),
  );
  expect(state.delete).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "warning",
      description: expect.stringMatching(/check.*project/i),
    }),
  );
});
