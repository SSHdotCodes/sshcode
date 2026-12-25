// @vitest-environment jsdom
import { RegistryProvider } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ThreadId,
  type StorageCleanupReport,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  run: vi.fn(),
  report: null as StorageCleanupReport | null,
  maintenanceSupported: true,
  computers: ["env"],
  namesHidden: false,
}));

vi.mock("../../hooks/usePrivacyMode", async () => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  type Kind = Parameters<typeof privacyLabel>[1];
  return {
    ...(await import("~/test/namesShown")),
    usePrivacyMode: () => state.namesHidden,
    privateNameNow: (kind: Kind, identity: string, label: string) =>
      privacyLabel(state.namesHidden, kind, identity, label),
    usePrivacyLabel: () => (kind: Kind, identity: string, label: string) =>
      privacyLabel(state.namesHidden, kind, identity, label),
  };
});

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const report = Atom.make(() => ({ _tag: "Success", value: state.report, waiting: false }));
  const allowed = Atom.make(true);
  return {
    serverEnvironment: {
      storageCleanupReport: () => report,
      runStorageCleanup: { permissionAtom: () => allowed },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => {
    const computers = state.computers.map((environmentId) => ({
      environmentId,
      label: environmentId === "env" ? "Machine" : environmentId,
      serverConfig: {
        settings: state.settings,
        environment: {
          capabilities: {
            storageCleanup: true,
            storageCleanupRun: true,
            ...(state.maintenanceSupported ? { storageMaintenance: true } : {}),
            settledWorktreeCleanup: true,
          },
        },
      },
    }));
    return {
      scope: { kind: "environment" },
      environments: computers,
      connectedEnvironments: computers,
      targets: [],
      target: null,
    };
  },
}));
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: () => state.settings,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => vi.fn(),
  useClearScopedSettings: () => vi.fn(),
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
  SettingsSection: ({ children }: { children: ReactNode }) => children,
  SettingsRow: ({
    title,
    description,
    control,
  }: {
    title: ReactNode;
    description: ReactNode;
    control: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {control}
    </div>
  ),
  SettingResetButton: () => null,
  useRelativeTimeTick: () => undefined,
  useSettingsSearchTargetId: () => null,
  useSettingsSearchTarget: () => undefined,
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() } }));

import { toastManager } from "../ui/toast";
import { StorageSettingsPanel, worktreesLocationDescription } from "./StorageSettings";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: {
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    },
    projectSettingsOverrides: {},
  };
  state.report = null;
  state.maintenanceSupported = true;
  state.computers = ["env"];
  state.namesHidden = false;
  state.run.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () =>
    root.render(
      <RegistryProvider>
        <StorageSettingsPanel />
      </RegistryProvider>,
    ),
  );
  return Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Delete now",
  )!;
}

it.each(["machine-wide immediate", "project custom"])(
  "runs cleanup when only %s settled retention is enabled",
  async (scope) => {
    if (scope === "machine-wide immediate") {
      state.settings = {
        ...state.settings,
        storageCleanup: { ...state.settings.storageCleanup, worktreeSettledAfterDays: 0 },
      };
    } else {
      state.settings = {
        ...state.settings,
        projectSettingsOverrides: {
          [ProjectId.make("project")]: {
            worktreeCleanup: {
              mode: "custom",
              rules: { ...state.settings.storageCleanup, worktreeSettledAfterDays: 7 },
            },
          },
        },
      };
    }
    const report: StorageCleanupReport = {
      trigger: "manual",
      startedAt: "2026-10-14T12:00:00.000Z",
      finishedAt: "2026-10-14T12:00:01.000Z",
      entries: [],
      counts: { removed: 0, kept: 0, failed: 0 },
      omittedCount: 0,
      bytesFreed: 0,
    };
    let complete!: (result: { _tag: "Success"; value: StorageCleanupReport }) => void;
    state.run.mockImplementation(() => new Promise((resolve) => (complete = resolve)));
    const button = await render();

    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(state.run).toHaveBeenCalledExactlyOnceWith({ environmentId: "env", input: {} });
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Deleting…");

    await act(async () => complete({ _tag: "Success", value: report }));
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Delete now");
  },
);

it("keeps cleanup disabled when settled retention and all other rules are off", async () => {
  const button = await render();

  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(state.run).not.toHaveBeenCalled();
});

it("allows a storage preview with retention off and does not run maintenance without selection", async () => {
  const report: StorageCleanupReport = {
    trigger: "manual",
    startedAt: "2026-10-14T12:00:00.000Z",
    finishedAt: "2026-10-14T12:00:01.000Z",
    entries: [],
    counts: { removed: 0, kept: 0, failed: 0 },
    omittedCount: 0,
    bytesFreed: 0,
  };
  state.run.mockResolvedValue({ _tag: "Success", value: report });
  await render();
  const review = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Review storage",
  )!;
  expect(review.disabled).toBe(false);
  expect(state.run).not.toHaveBeenCalled();
  await act(async () => review.click());
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: "env",
    input: { action: "preview" },
  });
});

it("doesn't say it is deleting while storage is only reviewed", async () => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, worktreeSettledAfterDays: 7 },
  };
  state.run.mockImplementation(() => new Promise(() => undefined));
  const deleteNow = await render();
  await act(async () =>
    Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent === "Review storage")!
      .click(),
  );
  expect(deleteNow.disabled).toBe(true);
  expect(deleteNow.textContent).toBe("Delete now");
  expect(container.textContent).toContain("Working…");
});

it("hides maintenance actions for older servers so preview cannot fall back to legacy deletion", async () => {
  state.maintenanceSupported = false;
  await render();
  expect(
    Array.from(container.querySelectorAll("button")).some(
      (button) => button.textContent === "Review storage",
    ),
  ).toBe(false);
  expect(state.run).not.toHaveBeenCalled();
});

it("shows cancellation counts, full worktree paths and database requirements before owner actions", async () => {
  state.report = {
    trigger: "manual",
    startedAt: "2026-10-14T12:00:00.000Z",
    finishedAt: "2026-10-14T12:00:01.000Z",
    entries: [],
    counts: { removed: 0, kept: 0, failed: 0 },
    omittedCount: 0,
    bytesFreed: 0,
    maintenance: {
      previewId: "preview-1",
      staleQueuedRunCount: 441,
      database: {
        databaseBytes: 14 * 1024 ** 3,
        freelistBytes: 4 * 1024 ** 3,
        walBytes: 32 * 1024 ** 2,
        estimatedGainBytes: 4 * 1024 ** 3 + 32 * 1024 ** 2,
        freeDiskBytes: 1024 ** 3,
        requiredFreeBytes: 16 * 1024 ** 3,
        mode: "vacuum",
        canReclaim: false,
      },
    },
  };
  state.run.mockResolvedValue({ _tag: "Success", value: state.report });
  await render();
  const cancel = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Cancel 441 queued runs",
  )!;
  const reclaim = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Reclaim space",
  )!;
  expect(container.textContent).toContain("441 stale queued runs");
  expect(container.textContent).toContain("messages visible in conversation history");
  expect(container.textContent).toContain("Free pages:");
  expect(container.textContent).toContain("required:");
  expect(reclaim.disabled).toBe(true);
  expect(state.run).not.toHaveBeenCalled();
  await act(async () => cancel.click());
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: "env",
    input: { action: "cancel-stale-queued-runs", previewId: "preview-1" },
  });
});

it("shows an orphan's full path and size while keeping thread row titles unchanged", async () => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, worktreeSettledAfterDays: 0 },
  };
  state.report = {
    trigger: "manual",
    startedAt: "2026-10-14T12:00:00.000Z",
    finishedAt: "2026-10-14T12:00:01.000Z",
    entries: [
      {
        kind: "worktree",
        outcome: "kept",
        path: "/worktrees/repo/orphan",
        threadId: null,
        threadTitle: null,
        reason: "No chat uses this folder, and it is not a Git worktree",
        bytes: 6600000,
        files: null,
      },
      {
        kind: "worktree",
        outcome: "kept",
        path: "/worktrees/repo/thread-checkout",
        threadId: ThreadId.make("thread"),
        threadTitle: "Thread title",
        reason: "Its chat is still working or has work waiting",
        bytes: null,
        files: null,
      },
    ],
    counts: { removed: 0, kept: 2, failed: 0 },
    omittedCount: 0,
    bytesFreed: 0,
  };
  await render();
  const lastRun = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Last run"),
  )!;
  await act(async () => lastRun.click());
  const titles = Array.from(container.querySelectorAll("h3"), (heading) => heading.textContent);
  expect(titles).toContain("/worktrees/repo/orphan");
  expect(titles).toContain("thread-checkout");
  expect(titles).not.toContain("/worktrees/repo/thread-checkout");
  expect(container.textContent).toContain("No chat uses this folder, and it is not a Git worktree");
  expect(container.textContent).toContain("6.29 MB");
  expect(container.textContent).toContain("0 B recovered.");
});

it("gives a worktree location example for the server's own OS", () => {
  expect(worktreesLocationDescription(["darwin", "linux"])).toContain("such as ~/worktrees.");
  expect(worktreesLocationDescription(["darwin"])).not.toContain("D:");
  expect(worktreesLocationDescription(["windows"])).toContain(
    "on any drive, such as D:\\worktrees.",
  );
  expect(worktreesLocationDescription(["darwin", "windows"])).toContain(
    "such as ~/worktrees, or D:\\worktrees on Windows.",
  );
});

const preview = (staleQueuedRunCount: number) =>
  ({
    entries: [],
    omittedCount: 0,
    bytesFreed: 0,
    counts: { removed: 0, kept: 0, failed: 0 },
    finishedAt: "2026-12-25T12:00:00.000Z",
    maintenance: {
      previewId: "preview",
      staleQueuedRunCount,
      database: {
        databaseBytes: 10,
        freelistBytes: 5,
        walBytes: 1,
        estimatedGainBytes: 5,
        freeDiskBytes: 100,
        requiredFreeBytes: 20,
        mode: "vacuum",
        canReclaim: true,
      },
    },
  }) as unknown as StorageCleanupReport;
const buttonNames = () =>
  [...container.querySelectorAll("button")].map((button) => button.textContent);

it("says it is working only on the button that was pressed", async () => {
  state.computers = ["Mac", "Tower"];
  state.report = preview(0);
  await render();
  state.run.mockReturnValue(new Promise(() => {}));
  const review = [...container.querySelectorAll("button")].filter(
    (button) => button.textContent === "Review storage",
  );
  expect(review).toHaveLength(2);
  await act(async () => review[0]!.click());
  expect(buttonNames().filter((name) => name === "Working…")).toHaveLength(1);
  expect(buttonNames().filter((name) => name === "Reclaim space")).toHaveLength(2);
});

it("counts one stale queued run as one", async () => {
  state.report = preview(1);
  await render();
  expect(container.textContent).toContain("1 stale queued run. ");
  expect(buttonNames()).toContain("Cancel 1 queued run");
});

it("does not call a review of the storage a cleanup that ran", async () => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, logsAfterDays: 8 },
  };
  state.report = preview(0);
  await render();
  expect(container.textContent).toContain("Nothing was deleted.");
  expect(container.textContent).not.toContain("recovered");
});

it("says what a storage action did, not that nothing was recovered", async () => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, logsAfterDays: 8 },
  };
  const message = "Removed /worktrees/repo/old. Its chats and branch are kept.";
  const report = preview(0);
  state.report = { ...report, maintenance: { ...report.maintenance!, message } };
  await render();
  expect(container.textContent).toContain(message);
  expect(container.textContent).not.toContain("0 B recovered");
});

it("shows no chat title or folder of a worktree while names are hidden", async () => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, logsAfterDays: 8 },
  };
  const report = preview(0);
  const worktree = { kind: "worktree", outcome: "kept", reason: "A chat uses it", files: null };
  state.report = {
    ...report,
    entries: [
      {
        ...worktree,
        path: "/worktrees/secret-plan/fold",
        threadId: "chat",
        threadTitle: "Secret chat",
        bytes: 5,
        removable: true,
      },
      { ...worktree, path: "/worktrees/secret-plan/orphan", threadId: null, threadTitle: null },
    ],
    maintenance: {
      ...report.maintenance!,
      message: "Removed /worktrees/secret-plan/old. Its chats and branch are kept.",
    },
  } as unknown as StorageCleanupReport;
  const openLastRun = async () => {
    await render();
    const fold = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Last run"),
    )!;
    if (!container.textContent?.includes("A chat uses it")) await act(async () => fold.click());
  };
  await openLastRun();
  expect(container.textContent).toContain("/worktrees/secret-plan/fold");
  expect(container.textContent).toContain("Secret chat");

  state.namesHidden = true;
  await act(async () => root.render(null));
  await openLastRun();
  expect(container.textContent).toContain("A chat uses it");
  expect(container.innerHTML).not.toMatch(/secret/i);

  const message = "Removed /worktrees/secret-plan/fold. Its chats and branch are kept.";
  state.run.mockResolvedValue({ _tag: "Success", value: { maintenance: { message } } });
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Remove worktree")!
      .click(),
  );
  expect(state.run).toHaveBeenLastCalledWith({
    environmentId: "env",
    input: {
      action: "remove-worktree",
      path: "/worktrees/secret-plan/fold",
      previewId: "preview",
    },
  });
  expect(JSON.stringify(vi.mocked(toastManager.add).mock.calls)).toContain("Its chats and branch");
  expect(JSON.stringify(vi.mocked(toastManager.add).mock.calls)).not.toContain("secret");
});
