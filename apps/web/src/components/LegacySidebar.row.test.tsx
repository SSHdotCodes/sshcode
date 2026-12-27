// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";

vi.mock("../state/session", async (original) => ({
  ...(await original<object>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<object>()),
  useEnvironment: () => null,
  usePrimaryEnvironmentId: () => "mac",
}));
vi.mock("../state/terminalSessions", async (original) => ({
  ...(await original<object>()),
  useThreadRunningTerminalIds: () => [],
}));
vi.mock("../portDiscoveryState", async (original) => ({
  ...(await original<object>()),
  useThreadDiscoveredPorts: () => [],
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("~/hooks/useSupportsMultiplePullRequests", () => ({
  useSupportsMultiplePullRequests: () => true,
}));
vi.mock("./ThreadStatusIndicators", async (original) => ({
  ...(await original<object>()),
  useLinkedThreadPullRequest: () => null,
  ThreadWorktreeIndicator: () => null,
  ThreadTerminalStatusButton: () => null,
}));

const { SidebarThreadRow } = await import("./LegacySidebar");

let container: HTMLDivElement;
let root: Root;
const navigateToThread = vi.fn(async () => {});
const commitRename = vi.fn(async () => {});
const cancelRename = vi.fn();
const show = (overrides: Partial<ComponentProps<typeof SidebarThreadRow>>) =>
  act(() =>
    root.render(
      <SidebarThreadRow
        thread={makeThreadFixture({
          environmentId: EnvironmentId.make("mac"),
          id: ThreadId.make("chat"),
          title: "Old title",
        })}
        orderedProjectThreadKeys={["mac:chat"]}
        isActive={false}
        openPullRequestsInRightPanel={false}
        jumpLabel={null}
        appSettingsConfirmThreadArchive
        renamingThreadKey={null}
        renamingTitle=""
        setRenamingTitle={vi.fn()}
        startThreadRename={vi.fn()}
        renamingInputRef={{ current: null }}
        renamingCommittedRef={{ current: false }}
        confirmingArchiveThreadKey={null}
        setConfirmingArchiveThreadKey={vi.fn()}
        confirmArchiveButtonRefs={{ current: new Map() }}
        handleThreadClick={vi.fn()}
        navigateToThread={navigateToThread}
        handleMultiSelectContextMenu={async () => {}}
        handleThreadContextMenu={async () => {}}
        clearSelection={vi.fn()}
        commitRename={commitRename}
        cancelRename={cancelRename}
        attemptArchiveThread={async () => {}}
        openPrLink={() => false}
        onFileDropThreads={vi.fn()}
        {...overrides}
      />,
    ),
  );
const press = async (element: Element, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => void element.dispatchEvent(event));
  return event;
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps renaming while a Japanese word is being confirmed", async () => {
  await show({ renamingThreadKey: "mac:chat", renamingTitle: "にほ" });
  const input = container.querySelector("input")!;

  await press(input, "Enter", { isComposing: true });
  await press(input, "Escape", { isComposing: true });
  expect(commitRename).not.toHaveBeenCalled();
  expect(cancelRename).not.toHaveBeenCalled();

  await press(input, "Enter");
  expect(commitRename).toHaveBeenCalledOnce();
});

it("leaves Enter on the Confirm button to the button", async () => {
  await show({ confirmingArchiveThreadKey: "mac:chat" });

  const event = await press(
    container.querySelector('[aria-label="Confirm archive Old title"]')!,
    "Enter",
  );
  // A prevented key press never becomes the button's click.
  expect(event.defaultPrevented).toBe(false);
  expect(navigateToThread).not.toHaveBeenCalled();

  await press(container.querySelector("[role=link]")!, "Enter");
  expect(navigateToThread).toHaveBeenCalledOnce();
});

it("reflects a mute and its reversal from another device", async () => {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("second"),
    id: ThreadId.make("chat"),
  });
  const muted = () => container.querySelector('[aria-label="Notifications muted"]');
  await show({ thread });
  expect(muted()).toBeNull();
  await show({ thread: { ...thread, notificationsMuted: true } });
  expect(muted()).not.toBeNull();
  await show({ thread });
  expect(muted()).toBeNull();
});
