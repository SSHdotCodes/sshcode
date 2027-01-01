import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { visitElements } from "../../test/reactElementTree";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const state = vi.hoisted(() => ({
  canOperate: false,
  canWriteSettings: true,
  connected: true,
  second: false,
  hideNames: false,
  toast: vi.fn(),
  openEditor: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return {
    ...actual,
    useCallback: reactHookHarness.useCallback,
    useEffect: () => undefined,
    useMemo: reactHookHarness.useMemo,
    useRef: reactHookHarness.useRef,
    useState: reactHookHarness.useState,
  };
});

vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) => (atom === "config-path" ? "/fixture/keybindings.json" : []),
}));

vi.mock("@tanstack/react-router", () => ({ useLocation: () => "" }));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../state/server", () => ({
  primaryServerKeybindingsAtom: "keybindings",
  primaryServerKeybindingsConfigPathAtom: "config-path",
  primaryServerAvailableEditorsAtom: "editors",
  serverEnvironment: { upsertKeybinding: state.upsert, removeKeybinding: state.remove },
}));

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironment: () => ({ environmentId: "primary-settings" }),
}));

vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => {
    const environment = {
      environmentId: "primary-settings",
      label: "Mac",
      serverConfig: {
        keybindings: [],
        keybindingsConfigPath: "/fixture/keybindings.json",
        availableEditors: [],
      },
    };
    return state.connected
      ? {
          environment,
          connectedEnvironments: state.second
            ? [environment, { ...environment, environmentId: "second", label: "Tower" }]
            : [environment],
        }
      : { environment: null, connectedEnvironments: [] };
  },
}));

vi.mock("../../state/session", () => {
  const hasScope = (environmentId: EnvironmentId | null, scope: string) =>
    (environmentId === "primary-settings" || (state.second && environmentId === "second")) &&
    (scope === "orchestration:operate"
      ? state.canOperate
      : scope === "settings:write" && state.canWriteSettings);
  return {
    useEnvironmentScope: hasScope,
    readEnvironmentScope: hasScope,
    useEnvironmentsWithScope: () =>
      new Set(state.canWriteSettings ? ["primary-settings", "second"] : []),
  };
});

vi.mock("../../hooks/usePrivacyMode", () => ({
  privateNameNow: (kind: string, _identity: string, label: string) =>
    state.hideNames ? kind : label,
}));

vi.mock("../ui/toast", () => ({ toastManager: { add: state.toast } }));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));

vi.mock("../../editorPreferences", () => ({
  useOpenInPreferredEditor: (environmentId: EnvironmentId) => (path: string) =>
    state.openEditor({ environmentId, path }),
}));

import { KeybindingsSettingsPanel } from "./KeybindingsSettings";

function renderPanel() {
  hooks.beginRender();
  return KeybindingsSettingsPanel();
}

function openButton(panel: unknown) {
  const button = visitElements(
    panel,
    (element) => element.props["aria-label"] === "Open keybindings.json",
  );
  if (!button) throw new Error("Missing Open keybindings.json action.");
  return button;
}

describe("KeybindingsSettings editor permission", () => {
  beforeEach(() => {
    hooks.reset();
    state.canOperate = false;
    state.canWriteSettings = true;
    state.connected = true;
    state.openEditor.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
    state.upsert.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
    state.remove.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  });

  it("rejects editor launches when settings writes are the only write grant", () => {
    const button = openButton(renderPanel());
    (button.props.onClick as () => void)();

    expect(state.openEditor).not.toHaveBeenCalled();
    expect(button.props.disabled).toBe(true);
  });

  it("opens the primary environment's file after operate is granted without settings writes", () => {
    state.canWriteSettings = false;
    renderPanel();
    state.canOperate = true;
    const button = openButton(renderPanel());
    expect(button.props.disabled).toBe(false);
    (button.props.onClick as () => void)();

    expect(state.openEditor).toHaveBeenCalledWith({
      environmentId: "primary-settings",
      path: "/fixture/keybindings.json",
    });
  });

  it("rejects a queued editor launch after operate is revoked", () => {
    state.canOperate = true;
    const open = openButton(renderPanel()).props.onClick as () => void;
    state.canOperate = false;
    open();

    expect(state.openEditor).not.toHaveBeenCalled();
    expect(openButton(renderPanel()).props.disabled).toBe(true);
  });
});

function noticeText(panel: unknown) {
  const notice = visitElements(panel, (element) => element.type === "p");
  return notice?.props.children;
}

describe("KeybindingsSettings write notice", () => {
  beforeEach(() => {
    hooks.reset();
    state.canWriteSettings = true;
    state.connected = true;
  });

  // The hosted app has no environment until one is paired, so the editor is
  // locked for a missing connection, not a missing permission.
  it("asks for a connected environment when none is connected", () => {
    state.connected = false;
    expect(noticeText(renderPanel())).toBe("Connect a computer to change keybindings.");
  });

  it("names the permission when the connection cannot write settings", () => {
    state.canWriteSettings = false;
    expect(noticeText(renderPanel())).toBe(
      "This connection can view keybindings but cannot change them.",
    );
  });
});

describe("KeybindingsSettings clash warnings", () => {
  beforeEach(() => {
    hooks.reset();
    state.canWriteSettings = true;
    state.connected = true;
  });

  it("still knows the shortcuts that the filter hides", () => {
    const find = () => {
      const panel = renderPanel();
      return {
        filter: visitElements(panel, (element) => typeof element.props.query === "string"),
        groups: visitElements(panel, (element) => Array.isArray(element.props.groups)),
      };
    };
    const everything = (find().groups!.props.allRows as unknown[]).length;
    (find().filter!.props.onChange as (query: string) => void)("split");
    const { groups } = find();

    expect((groups!.props.groups as unknown[]).length).toBe(1);
    expect((groups!.props.allRows as unknown[]).length).toBe(everything);
  });
});

describe("KeybindingsSettings new keybinding form", () => {
  beforeEach(() => {
    hooks.reset();
    state.canWriteSettings = true;
    state.connected = true;
    state.upsert.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  });

  it("stays open when another row is saved, and closes when it is saved itself", async () => {
    const form = () =>
      visitElements(renderPanel(), (element) => Array.isArray(element.props.commandOptions));
    const add = visitElements(
      renderPanel(),
      (element) =>
        Array.isArray(element.props.children) &&
        element.props.children.includes("Add keybinding") &&
        typeof element.props.onClick === "function",
    );
    (add!.props.onClick as () => void)();
    const save = form()!.props.onSave as (input: object) => void;

    save({
      command: "terminal.toggle",
      key: "mod+l",
      replace: { command: "terminal.toggle", key: "mod+j" },
    });
    await new Promise((resolve) => setTimeout(resolve));
    expect(state.upsert).toHaveBeenCalledOnce();
    expect(form()).not.toBeNull();

    save({ command: "terminal.toggle", key: "mod+m" });
    await new Promise((resolve) => setTimeout(resolve));
    expect(form()).toBeNull();
  });
});

describe("KeybindingsSettings for several computers", () => {
  beforeEach(() => {
    hooks.reset();
    state.canWriteSettings = true;
    state.connected = true;
    state.second = true;
    state.toast.mockReset();
  });
  afterEach(() => {
    state.second = false;
  });

  it.each(["onSave", "onReset", "onRemove"])(
    "reports a missing reply and the other computer's refusal together for %s",
    async (action) => {
      const answer = async ({ environmentId }: { environmentId: string }) =>
        environmentId === "second"
          ? AsyncResult.failure(Cause.fail(new Error("Disk full")))
          : AsyncResult.failure(Cause.interrupt());
      state.upsert.mockReset().mockImplementation(answer);
      state.remove.mockReset().mockImplementation(answer);
      const groups = visitElements(renderPanel(), (element) =>
        Array.isArray(element.props.groups),
      )!;
      const row = (groups.props.allRows as { defaultKey?: string }[]).find(
        (row) => row.defaultKey,
      )!;
      (groups.props[action] as (input: object) => void)(row);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const notice = state.toast.mock.lastCall?.[0];
      expect(notice?.title).toBe("Save not confirmed");
      expect(notice.description).toContain("Check the setting on Mac");
      expect(notice.description).toContain("Tower: Disk full");
      expect(notice.data.whenNamesHidden.description).not.toMatch(/Mac|Tower|Disk full/);
    },
  );

  it("names the computer that did not take a change", async () => {
    const answer = async ({ environmentId }: { environmentId: string }) =>
      environmentId === "second"
        ? AsyncResult.failure(Cause.fail(new Error("Disk full")))
        : AsyncResult.success(undefined);
    state.upsert.mockReset().mockImplementation(answer);
    state.remove.mockReset().mockImplementation(answer);
    const groups = visitElements(renderPanel(), (element) => Array.isArray(element.props.groups))!;

    (groups.props.onSave as (input: object) => void)({ command: "terminal.toggle", key: "mod+l" });
    await new Promise((resolve) => setTimeout(resolve));
    expect(state.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "Could not save keybinding on Tower",
        description: "Disk full",
      }),
    );

    const [row] = groups.props.allRows as unknown[];
    (groups.props.onRemove as (row: unknown) => void)(row);
    await new Promise((resolve) => setTimeout(resolve));
    expect(state.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Could not remove keybinding on Tower" }),
    );

    state.hideNames = true;
    (groups.props.onRemove as (row: unknown) => void)(row);
    await new Promise((resolve) => setTimeout(resolve));
    state.hideNames = false;
    expect(state.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Could not remove keybinding on Computer" }),
    );
  });
});
