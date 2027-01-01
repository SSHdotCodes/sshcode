import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { NewProjectScriptInput } from "../projectScriptEditor";

const commands = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  upsertKeybinding: vi.fn(),
  removeKeybinding: vi.fn(),
}));

// A browser client: the shortcut must still reach the environment's keybindings.
vi.mock("../../env", () => ({ isElectron: false }));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: "updateSettings",
    upsertKeybinding: "upsertKeybinding",
    removeKeybinding: "removeKeybinding",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: keyof typeof commands) => commands[command],
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() } }));

import { toastManager } from "../ui/toast";
import { useProjectScriptSettings } from "./useProjectScriptSettings";

const environmentId = EnvironmentId.make("remote");
const lint: ProjectScript = {
  id: "lint",
  name: "Lint",
  command: "vp lint",
  icon: "lint",
  runOnWorktreeCreate: false,
};
const lintBinding: ResolvedKeybindingsConfig = [
  {
    command: "script.lint.run",
    shortcut: {
      key: "k",
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      modKey: true,
    },
  },
];
const input = (keybinding: string | null): NewProjectScriptInput => ({
  name: lint.name,
  command: lint.command,
  icon: lint.icon,
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  keybinding,
  previewUrl: null,
  autoOpenPreview: false,
});

type ProjectScriptSettings = ReturnType<typeof useProjectScriptSettings>;

function Probe(props: {
  keybindings: ResolvedKeybindingsConfig;
  onResult: (settings: ProjectScriptSettings) => void;
}) {
  props.onResult(
    useProjectScriptSettings([
      {
        environmentId,
        label: "Computer",
        settings: DEFAULT_SERVER_SETTINGS,
        keybindings: props.keybindings,
        project: {
          id: ProjectId.make("project"),
          scripts: [{ ...lint, runOnWorktreeCreate: true }],
        },
      },
    ]),
  );
  return null;
}

let renderer: ReactTestRenderer | undefined;

function renderSettings(keybindings: ResolvedKeybindingsConfig) {
  let settings: ProjectScriptSettings | undefined;
  act(() => {
    renderer = create(<Probe keybindings={keybindings} onResult={(next) => (settings = next)} />);
  });
  return settings!;
}

async function submitInAct(submit: ProjectScriptSettings["submit"], keybinding: string | null) {
  let result: Awaited<ReturnType<typeof submit>> | undefined;
  await act(async () => {
    result = await submit(lint.id, input(keybinding));
  });
  return result!;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  for (const command of Object.values(commands)) {
    command.mockResolvedValue(AsyncResult.success(undefined));
  }
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe("useProjectScriptSettings in a browser client", () => {
  it("keeps the shortcut when only the command changes", async () => {
    const { submit } = renderSettings(lintBinding);
    const { keybinding: _unchanged, ...rest } = input(null);
    await act(async () => {
      const result = await submit(lint.id, { ...rest, command: "vp lint src" });
      expect(result._tag).toBe("Success");
    });
    expect(commands.updateSettings).toHaveBeenCalledOnce();
    expect(commands.removeKeybinding).not.toHaveBeenCalled();
    expect(commands.upsertKeybinding).not.toHaveBeenCalled();
  });

  it("saves a recorded action shortcut", async () => {
    const { submit } = renderSettings([]);

    const result = await submitInAct(submit, "mod+shift+k");

    expect(result._tag).toBe("Success");
    expect(commands.upsertKeybinding).toHaveBeenCalledWith({
      environmentId,
      input: expect.objectContaining({ key: "mod+shift+k", command: "script.lint.run" }),
    });
  });

  it("removes a cleared action shortcut", async () => {
    const { submit } = renderSettings(lintBinding);

    const result = await submitInAct(submit, null);

    expect(result._tag).toBe("Success");
    expect(commands.removeKeybinding).toHaveBeenCalledWith({
      environmentId,
      input: expect.objectContaining({ key: "mod+shift+k", command: "script.lint.run" }),
    });
    expect(commands.upsertKeybinding).not.toHaveBeenCalled();
  });
});

it("does not clear another action's setup role when the edited action is gone", async () => {
  const { submit } = renderSettings([]);
  await act(async () => {
    const result = await submit("gone", { ...input(null), runOnWorktreeCreate: true });
    expect(result._tag).toBe("Failure");
  });
  expect(commands.updateSettings).not.toHaveBeenCalled();
});

it.each(["shortcut", "second computer", "lost reply"])(
  "retries one new action after a problem with the %s without adding a second copy",
  async (failure) => {
    const saved = new Map<string, readonly ProjectScript[]>();
    const computers = [environmentId, EnvironmentId.make("second")];
    let settings!: ProjectScriptSettings;
    function Editor({ changed }: { changed: (value: ProjectScriptSettings) => void }) {
      changed(
        useProjectScriptSettings(
          computers.map((id) => ({
            environmentId: id,
            label: String(id),
            settings: { ...DEFAULT_SERVER_SETTINGS, defaultProjectScripts: saved.get(id) ?? [] },
            keybindings: [],
          })),
        ),
      );
      return null;
    }
    const refused = AsyncResult.failure(Cause.fail(new Error("Disk full")));
    let first = true;
    commands.updateSettings.mockImplementation(async ({ environmentId: id, input: { patch } }) => {
      if (first && failure === "second computer" && id === "second") return refused;
      saved.set(id, patch.defaultProjectScripts);
      if (first && failure === "lost reply") return AsyncResult.failure(Cause.interrupt());
      return AsyncResult.success(undefined);
    });
    if (failure === "shortcut") commands.upsertKeybinding.mockResolvedValueOnce(refused);
    const draft = { scriptId: null, initial: input("mod+l") };
    const save = () => settings.submit(null, draft.initial, draft);
    act(() => {
      renderer = create(<Editor changed={(next) => (settings = next)} />);
    });
    await act(async () => {
      expect((await save())._tag).toBe("Failure");
    });
    expect(saved.get(environmentId)).toEqual([lint]);
    first = false;
    await act(async () => {
      expect((await save())._tag).toBe("Success");
    });
    for (const id of computers) expect(saved.get(id)).toEqual([lint]);
    expect(toastManager.add).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining(
          failure === "lost reply" ? "Check" : "Actions saved on remote",
        ),
        title:
          failure === "shortcut"
            ? "Actions saved, shortcut not saved"
            : failure === "lost reply"
              ? "Action save not confirmed"
              : "Actions saved on some computers",
      }),
    );
  },
);

it("saves an edited retry after the computer that kept the first version refused it once", async () => {
  const saved = new Map<string, readonly ProjectScript[]>();
  const computers = [environmentId, EnvironmentId.make("second")];
  let settings!: ProjectScriptSettings;
  function Editor({ changed }: { changed: (value: ProjectScriptSettings) => void }) {
    changed(
      useProjectScriptSettings(
        computers.map((id) => ({
          environmentId: id,
          label: String(id),
          settings: { ...DEFAULT_SERVER_SETTINGS, defaultProjectScripts: saved.get(id) ?? [] },
          keybindings: [],
        })),
      ),
    );
    return null;
  }
  let refusing: string | null = "second";
  commands.updateSettings.mockImplementation(async ({ environmentId: id, input: { patch } }) => {
    if (id === refusing) return AsyncResult.failure(Cause.fail(new Error("Disk full")));
    saved.set(id, patch.defaultProjectScripts);
    return AsyncResult.success(undefined);
  });
  const draft = { scriptId: null, initial: input(null) };
  const save = async (command: string) => {
    let result: Awaited<ReturnType<ProjectScriptSettings["submit"]>> | undefined;
    await act(async () => {
      result = await settings.submit(null, { ...input(null), command }, draft);
    });
    return result!._tag;
  };
  act(() => {
    renderer = create(<Editor changed={(next) => (settings = next)} />);
  });
  // The first computer has the action, the second one not.
  expect(await save("vp lint")).toBe("Failure");
  refusing = environmentId;
  expect(await save("vp lint src")).toBe("Failure");
  expect(saved.get(environmentId)).toEqual([lint]);
  refusing = null;
  expect(await save("vp lint src")).toBe("Success");
  for (const id of computers) expect(saved.get(id)).toEqual([{ ...lint, command: "vp lint src" }]);
});
