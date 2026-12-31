import { EnvironmentId, type PullRequestCheck } from "@t3tools/contracts";
import { act, cloneElement, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  status: "success" as PullRequestCheck["status"],
  extraStatus: null as PullRequestCheck["status"] | null,
  perform: vi.fn(),
  runner: vi.fn(),
}));

vi.mock("~/state/entities", () => ({ useServerConfig: () => null }));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: {} }));
vi.mock("~/hooks/useLiveRefresh", () => ({ useLiveRefresh: () => {} }));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      number: 1,
      title: "Test PR",
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      headBranch: "feature",
      headSha: "abc123",
      baseBranch: "main",
      changedFiles: 1,
      additions: 1,
      deletions: 0,
      checks: [state.status, ...(state.extraStatus ? [state.extraStatus] : [])].map((status) => ({
        name: `CI-${status}`,
        status,
        description: null,
        url: null,
      })),
      capabilities: { actions: ["merge"], mergeMethods: ["merge"] },
      viewerPermissions: { actions: ["merge"] },
      mergeCapabilities: { merge: true, squash: false, rebase: false },
    },
    dataUpdatedAt: 1,
    isPending: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("../pullRequest/usePullRequestActions", () => ({
  usePullRequestActionRunner: (options: unknown) => {
    state.runner(options);
    return { actionPending: false, perform: state.perform };
  },
  usePullRequestHandoffs: () => ({ handoff: null, startHandoff: vi.fn() }),
}));
vi.mock("../ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => children,
  PopoverTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, undefined, children),
  PopoverPopup: () => null,
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, undefined, children),
  TooltipPopup: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../ui/alert-dialog", () => ({
  AlertDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="alertdialog">{children}</div> : null,
  AlertDialogPopup: ({ children }: { children: ReactNode }) => children,
  AlertDialogHeader: ({ children }: { children: ReactNode }) => children,
  AlertDialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  AlertDialogDescription: ({ children }: { children: ReactNode }) => children,
  AlertDialogFooter: ({ children }: { children: ReactNode }) => children,
  AlertDialogClose: () => null,
}));

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { ThreadDetailsPrRow } from "./ThreadDetailsPrRow";

let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer?.unmount());
  vi.unstubAllGlobals();
  state.status = "success";
  state.extraStatus = null;
});

it("requires a new merge click after passing checks become pending and pass again", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const render = () => (
    <ThreadDetailsPrRow
      environmentId={EnvironmentId.make("environment")}
      pr={null}
      number={1}
      status={null}
      project={null}
      label="Test PR"
      openAriaLabel="Open PR"
      onOpen={vi.fn()}
    />
  );
  const clickMerge = () =>
    act(() => {
      renderer.root
        .findAllByType("button")
        .find((button) => button.children.includes("Merge"))!
        .props.onClick();
    });
  const dialogs = () => renderer.root.findAllByProps({ role: "alertdialog" });

  act(() => {
    renderer = create(render());
  });
  clickMerge();
  expect(dialogs()).toHaveLength(1);
  act(() => {
    state.status = "pending";
    renderer.update(render());
  });
  expect(dialogs()).toHaveLength(0);
  act(() => {
    state.status = "success";
    renderer.update(render());
  });
  expect(dialogs()).toHaveLength(0);
  clickMerge();
  expect(dialogs()).toHaveLength(1);
  expect(state.perform).not.toHaveBeenCalled();
  // The merge it confirms is of the commit whose checks it shows.
  expect(state.runner).toHaveBeenLastCalledWith(expect.objectContaining({ headSha: "abc123" }));
});

it.each<[PullRequestCheck["status"], PullRequestCheck["status"], string]>([
  ["success", "skipped", ""],
  ["failure", "cancelled", ""],
  ["success", "action-required", ""],
  ["success", "pending", "1/2"],
  ["failure", "pending", "1/2"],
])("shows a count only while checks run (%s, %s)", (status, extraStatus, count) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.status = status;
  state.extraStatus = extraStatus;
  act(() => {
    renderer = create(
      <ThreadDetailsPrRow
        environmentId={EnvironmentId.make("environment")}
        pr={null}
        number={1}
        status={null}
        project={null}
        label="Test PR"
        openAriaLabel="Open PR"
        onOpen={vi.fn()}
      />,
    );
  });
  const text = renderer.root
    .findAllByType("span")
    .map((span) => span.children.filter((child) => typeof child === "string").join(""));
  expect(text.filter((value) => /^\d+\/\d+$/.test(value))).toEqual(count ? [count] : []);
});

it("hides the linked request in chat details, its tooltip and the row's accessible name", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const open = vi.fn();
  await act(async () => {
    renderer = create(
      <ThreadDetailsPrRow
        environmentId={EnvironmentId.make("local")}
        pr={null}
        number={1}
        status={null}
        project={null}
        label="Test PR"
        openAriaLabel="https://zuqsite.invalid/owner/repo/pull/1"
        onOpen={open}
      />,
    );
  });
  const shown = () => JSON.stringify(renderer.toJSON());
  expect(shown()).toContain("Test PR");
  expect(shown()).toContain("zuqsite");
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
  );
  expect(shown()).not.toMatch(/Test PR|zuqsite|feature/);
  await act(async () =>
    renderer.root
      .findAllByType("button")
      .find((b) => b.props["aria-label"]?.includes("#1"))!
      .props.onClick({}),
  );
  expect(open).toHaveBeenCalledOnce();
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: false } }),
  );
  expect(shown()).toContain("Test PR");
});
