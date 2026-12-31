// @vitest-environment jsdom

import { DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("../state/queries", () => ({
  usePaginatedBranches: () => ({
    data: null,
    refs: [],
    error: null,
    isPending: false,
    isFetchingNextPage: false,
    refresh: () => {},
    loadNext: () => {},
  }),
}));

import { __setClientSettingsForTests } from "../hooks/useSettings";
import { WorktreeBaseBranchPicker } from "./WorktreeBaseBranchPicker";

afterEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.unstubAllGlobals();
});

it("shows a local branch when a new project has no remote", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: false });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() =>
    root.render(
      <>
        <label htmlFor="base">Base branch</label>
        <WorktreeBaseBranchPicker
          id="base"
          baseRefs={{
            refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
            hasPrimaryRemote: false,
            isRepo: true,
            totalCount: 1,
            nextCursor: null,
          }}
          environmentId={EnvironmentId.make("mac")}
          cwd="/repo"
          value="main"
          onValueChange={() => {}}
          startFromOrigin
          onStartFromOriginChange={() => {}}
        />
      </>,
    ),
  );
  const label = document.getElementById("base")?.textContent;
  act(() => root.unmount());
  container.remove();
  expect(label).toBe("From main");
});

it.each([
  [false, true],
  [true, false],
])("shows the chosen branch on the button unless names are hidden (%s)", (hidden, visible) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: hidden });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <>
        <label htmlFor="base">Base branch</label>
        <WorktreeBaseBranchPicker
          id="base"
          baseRefs={null}
          environmentId={EnvironmentId.make("mac")}
          cwd="/repo"
          value="secret-branch"
          onValueChange={() => {}}
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
        />
      </>,
    ),
  );
  expect(container.textContent!.includes("secret-branch")).toBe(visible);
  act(() => root.unmount());
  container.remove();
});
