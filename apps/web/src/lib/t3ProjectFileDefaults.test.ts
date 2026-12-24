import { AuthFilesystemReadScope, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  canReadFiles: true,
  executeAtomQuery: vi.fn(),
  getProjectFileQueryAtom: vi.fn(() => Atom.make(AsyncResult.initial())),
  resolveProjectFileQueryData: vi.fn(
    (_environmentId: EnvironmentId, _cwd: string, _relativePath: string | null, data: unknown) =>
      data,
  ),
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: mocks.executeAtomQuery,
}));

vi.mock("~/rpc/atomRegistry", () => ({
  appAtomRegistry: {},
}));

vi.mock("~/state/session", () => ({
  readEnvironmentScope: (_environmentId: EnvironmentId, scope: string) =>
    scope === AuthFilesystemReadScope && mocks.canReadFiles,
}));

vi.mock("~/components/files/projectFilesQueryState", () => ({
  getProjectFileQueryAtom: mocks.getProjectFileQueryAtom,
  resolveProjectFileQueryData: mocks.resolveProjectFileQueryData,
}));

import { readT3ProjectFile } from "./t3ProjectFileDefaults";

const environmentId = EnvironmentId.make("environment-1");

describe("readT3ProjectFile", () => {
  beforeEach(() => {
    mocks.canReadFiles = true;
    mocks.executeAtomQuery.mockReset();
    mocks.getProjectFileQueryAtom.mockClear();
    mocks.resolveProjectFileQueryData.mockClear();
  });

  it("skips projects.readFile when filesystem read scope is missing", async () => {
    mocks.canReadFiles = false;

    const result = await readT3ProjectFile(environmentId, "/repo");

    expect(result).toBeNull();
    expect(mocks.getProjectFileQueryAtom).not.toHaveBeenCalled();
    expect(mocks.executeAtomQuery).not.toHaveBeenCalled();
  });

  it("skips projects.readFile when workspaceRoot is blank", async () => {
    const result = await readT3ProjectFile(environmentId, "   ");

    expect(result).toBeNull();
    expect(mocks.getProjectFileQueryAtom).not.toHaveBeenCalled();
    expect(mocks.executeAtomQuery).not.toHaveBeenCalled();
  });

  it("uses no project defaults when the file query is interrupted", async () => {
    mocks.executeAtomQuery.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await expect(readT3ProjectFile(environmentId, "/repo")).resolves.toBeNull();
  });

  it("reads and parses t3.json when filesystem read scope is granted", async () => {
    mocks.executeAtomQuery.mockResolvedValueOnce(
      AsyncResult.success({
        relativePath: "t3.json",
        contents: JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        byteLength: 36,
        truncated: false,
      }),
    );

    const result = await readT3ProjectFile(environmentId, "/repo");

    expect(result).toEqual({ defaultThreadEnvMode: "worktree" });
    expect(mocks.getProjectFileQueryAtom).toHaveBeenCalledWith(environmentId, "/repo", "t3.json");
    expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
  });
});
