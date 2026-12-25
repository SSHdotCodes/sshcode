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
vi.mock("../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));

import { __setClientSettingsForTests } from "../hooks/useSettings";
import { WorktreeBaseBranchPicker } from "./WorktreeBaseBranchPicker";

afterEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.unstubAllGlobals();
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
