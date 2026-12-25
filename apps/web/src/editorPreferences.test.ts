import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  run: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
  remote: { mode: "local-exec" } as RemoteOpenState,
  openOverSsh: vi.fn(),
}));

vi.mock("react", () => ({ useCallback: (callback: unknown) => callback }));
vi.mock("./remoteOpen", () => ({
  useRemoteOpenState: () => state.remote,
  useRemoteCapableEditors: () => ["cursor", "zed"],
  openPathOverSsh: state.openOverSsh,
}));
vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId),
}));
vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: vi.fn(),
}));

import { useOpenInPreferredEditor } from "./editorPreferences";
import type { RemoteOpenState } from "./remoteOpen";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");

beforeEach(() => {
  state.allowed.clear();
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.getPreference.mockReset().mockReturnValue(null);
  state.setPreference.mockReset();
  state.remote = { mode: "local-exec" };
  state.openOverSsh.mockReset().mockResolvedValue(true);
});

it("does not use another environment's grant or change preferences when denied", async () => {
  state.allowed.add(primary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  const result = await open("/work/readme.md");
  assert(result._tag === "Failure");
  const error = Cause.squash(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(state.run).not.toHaveBeenCalled();
  expect(state.getPreference).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("checks revocation and regrant when a retained editor callback is invoked", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  state.allowed.delete(secondary);
  expect((await open("/work/readme.md:5"))._tag).toBe("Failure");
  expect(state.run).not.toHaveBeenCalled();

  state.allowed.add(secondary);
  expect(await open("/work/readme.md:5")).toMatchObject({ _tag: "Success", value: "vscode" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/readme.md:5", editor: "vscode" },
  });
  expect(state.setPreference).toHaveBeenCalledTimes(1);
});

it("keeps the stored available editor for an authorized launch", async () => {
  state.allowed.add(secondary);
  state.getPreference.mockReturnValue("cursor");
  const open = useOpenInPreferredEditor(secondary, ["vscode", "cursor"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "cursor" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work", editor: "cursor" },
  });
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("returns the existing failures for a missing environment or editor", async () => {
  state.allowed.add(secondary);
  expect((await useOpenInPreferredEditor(null, ["vscode"])("/work"))._tag).toBe("Failure");
  expect((await useOpenInPreferredEditor(secondary, [])("/work"))._tag).toBe("Failure");
  expect(state.run).not.toHaveBeenCalled();
});

it("keeps the chosen editor when a computer without it opens a file in another one", async () => {
  state.allowed.add(secondary);
  state.getPreference.mockReturnValue("zed");
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "vscode" });
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("opens a file of a chat on another computer here over SSH, not in an editor over there", async () => {
  state.allowed.add(secondary);
  state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "tower" } };
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  expect(await open("/work/readme.md:5")).toMatchObject({ _tag: "Success", value: "cursor" });
  const here = { editor: "cursor", host: "tower" };
  expect(state.openOverSsh).toHaveBeenLastCalledWith({
    ...here,
    absolutePath: "/work/readme.md:5",
    file: true,
  });
  await open("/work/logs", { folder: true });
  expect(state.openOverSsh).toHaveBeenLastCalledWith({
    ...here,
    absolutePath: "/work/logs",
    file: false,
  });
  expect(state.run).not.toHaveBeenCalled();
});

it("says why a file of another computer does not open", async () => {
  state.allowed.add(secondary);
  const message = async () => {
    const result = await useOpenInPreferredEditor(secondary, ["vscode"])("/work/readme.md");
    assert(result._tag === "Failure");
    return (Cause.squash(result.cause) as Error).message;
  };
  state.remote = { mode: "remote-unavailable" };
  expect(await message()).toContain("is on another computer that an editor here cannot reach");
  state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "tower" } };
  state.openOverSsh.mockResolvedValue(false);
  expect(await message()).toContain("could not start an editor");
  expect(state.run).not.toHaveBeenCalled();
});
