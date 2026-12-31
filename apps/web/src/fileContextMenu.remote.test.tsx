import { EnvironmentId } from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, create } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import type { RemoteOpenState } from "./remoteOpen";

const state = vi.hoisted(() => ({
  remote: { mode: "local-exec" } as RemoteOpenState,
  here: ["cursor"],
  openOverSsh: vi.fn(),
  run: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ availableEditors: ["vscode"] }),
}));
vi.mock("./state/server", () => ({ serverEnvironment: { configValueAtom: () => null } }));
vi.mock("./state/shell", () => ({ shellEnvironment: {} }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./components/ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("./remoteOpen", () => ({
  useRemoteOpenState: () => state.remote,
  useRemoteCapableEditors: () => state.here,
  openPathOverSsh: state.openOverSsh,
}));

import { useFileContextMenu } from "./fileContextMenu";

const environmentId = EnvironmentId.make("tower");
const file = { environmentId, filePath: "src/a.ts", workspaceRoot: "/work" };

async function menu() {
  let current!: ReturnType<typeof useFileContextMenu>;
  function Menu() {
    current = useFileContextMenu(environmentId);
    return null;
  }
  await act(async () => void create(<Menu />));
  return current;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.remote = { mode: "local-exec" };
  state.openOverSsh.mockReset().mockResolvedValue(true);
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.toast.mockReset();
});

it("opens a file of a chat on another computer in an editor here", async () => {
  state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "tower" } };
  const { activate, capabilities } = await menu();
  expect(capabilities.editorIds).toEqual(["cursor"]);
  await activate("editor:cursor", file);
  expect(state.openOverSsh).toHaveBeenCalledExactlyOnceWith({
    editor: "cursor",
    host: "tower",
    absolutePath: "/work/src/a.ts",
    file: true,
  });
  expect(state.run).not.toHaveBeenCalled();

  state.openOverSsh.mockResolvedValue(false);
  await activate("editor:cursor", file);
  expect(state.toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Could not open in Cursor" }),
  );
});

it("offers no editor for a computer that none here can reach, and its own ones on this one", async () => {
  state.remote = { mode: "remote-unavailable" };
  expect((await menu()).buildItems(file)).toEqual([]);

  state.remote = { mode: "local-exec" };
  const { activate, capabilities } = await menu();
  expect(capabilities.editorIds).toEqual(["vscode"]);
  await activate("editor:vscode", file);
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { cwd: "/work/src/a.ts", editor: "vscode" },
  });
});

it.each([
  ["File", "src/a.ts"],
  ["Folder", "src"],
] as const)(
  "hides the absolute path in a %s open error while recording",
  async (kind, filePath) => {
    state.run.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Editor unavailable"))),
    );
    const { activate } = await menu();
    await activate("open", { ...file, filePath, isDirectory: kind === "Folder" });
    const notice = state.toast.mock.lastCall![0];
    expect(notice.description).toBe(`/work/${filePath}`);
    expect({ ...notice, ...notice.data?.whenNamesHidden }.description).toBe(
      privacyLabel(true, kind, filePath, ""),
    );
  },
);
