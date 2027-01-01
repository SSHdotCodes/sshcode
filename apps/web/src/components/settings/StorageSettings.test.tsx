// @vitest-environment jsdom
import { RegistryProvider } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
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
  update: vi.fn(),
  worktreesDirectory: false,
  other: null as typeof DEFAULT_SERVER_SETTINGS | null,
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
  const readOnly = Atom.make(false);
  return {
    serverEnvironment: {
      storageCleanupReport: () => report,
      runStorageCleanup: { permissionAtom: (id: string) => (id === "viewer" ? readOnly : allowed) },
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
        settings: environmentId === "other" && state.other ? state.other : state.settings,
        environment: {
          capabilities: {
            storageCleanup: true,
            storageCleanupRun: environmentId !== "older",
            worktreeKeptPaths: true,
            ...(state.maintenanceSupported ? { storageMaintenance: true } : {}),
            settledWorktreeCleanup: true,
            ...(state.worktreesDirectory ? { worktreesDirectory: true } : {}),
          },
          platform: { os: "darwin", arch: "arm64" },
        },
      },
    }));
    return {
      scope: { kind: "environment" },
      environments: computers,
      connectedEnvironments: computers.filter((computer) => computer.environmentId !== "away"),
      targets: computers.map(({ serverConfig }) => ({
        settings: serverConfig.settings,
        sources: { worktreeCleanup: "environment" },
      })),
      target: null,
    };
  },
}));
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: () => state.settings,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
  useClearScopedSettings: () => vi.fn(),
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
  SettingsSection: ({ children }: { children: ReactNode }) => children,
  SettingsRow: ({
    title,
    description,
    status,
    control,
  }: {
    title: ReactNode;
    description: ReactNode;
    status?: ReactNode;
    control: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status}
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
import { RefusedSettings } from "./refusedSettings";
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
  state.worktreesDirectory = false;
  state.run.mockReset();
  state.update.mockReset();
  state.other = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(scopeKey?: string) {
  await act(async () =>
    root.render(
      <RegistryProvider>
        <RefusedSettings>
          <StorageSettingsPanel key={scopeKey} />
        </RefusedSettings>
      </RegistryProvider>,
    ),
  );
  return Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Delete now",
  )!;
}

it.each([true, false])(
  "shows mixed cleanup switches in either computer order (first enabled: %s)",
  async (first) => {
    state.computers = ["env", "other"];
    const enabled = {
      ...state.settings,
      storageCleanup: {
        ...state.settings.storageCleanup,
        worktreeOnMerge: true,
        worktreeOnDelete: true,
        worktreeUnchanged: true,
        worktreeSettledAfterDays: 0,
        worktreeAfterDays: 30,
        logsAfterDays: 8,
        browserArtifactsAfterDays: 2,
      },
    };
    state.other = first ? state.settings : enabled;
    if (first) state.settings = enabled;
    await render();
    const switches = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    expect(switches).toHaveLength(7);
    expect(switches.map((el) => el.getAttribute("aria-checked"))).toEqual(Array(7).fill("mixed"));
    expect(container.textContent).not.toContain("Off");
    await act(async () =>
      switches.find((el) => el.getAttribute("aria-label") === "Delete settled worktrees")!.click(),
    );
    expect(state.update).toHaveBeenCalledExactlyOnceWith({
      storageCleanup: { worktreeSettledAfterDays: null },
    });
  },
);

it("shows that cleanup is on with different day counts and never copies the first on blur", async () => {
  state.computers = ["env", "other"];
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, logsAfterDays: 14 },
  };
  state.other = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, logsAfterDays: 90 },
  };
  await render();
  const field = container.querySelector<HTMLInputElement>(
    '[aria-label="Delete old rotated logs in days"]',
  )!;
  await act(async () => field.focus());
  await act(async () => field.blur());
  expect(state.update).not.toHaveBeenCalled();
  expect(field.value).toBe("");
  expect(field.placeholder).toBe("Mixed");
  expect(
    container.querySelector('[aria-label="Delete old rotated logs"]')?.getAttribute("aria-checked"),
  ).toBe("true");
});

it("does not promise to keep ignored files when another computer deletes them", async () => {
  state.computers = ["env", "other"];
  state.other = state.settings;
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, worktreeKeepWhen: "any-local-files" },
  };
  await render();
  expect(container.textContent).not.toContain("Includes ignored files");
  expect(container.textContent).toContain("Some computers can delete ignored files");
});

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

it.each(["Delete now", "Review storage", "Reclaim space"])(
  "does not leave the previous report as the only answer when %s is interrupted",
  async (label) => {
    state.settings = {
      ...state.settings,
      storageCleanup: { ...state.settings.storageCleanup, logsAfterDays: 2 },
    };
    state.report = preview(0);
    state.run.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
    vi.mocked(toastManager.add).mockClear();
    await render();
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
    await act(async () => button.click());
    expect(state.run).toHaveBeenCalledOnce();
    expect(vi.mocked(toastManager.add)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title:
          label === "Review storage" ? "Storage review not confirmed" : "Cleanup not confirmed",
        description: expect.stringContaining("Machine"),
      }),
    );
    expect(button.disabled).toBe(false);
  },
);

it("keeps the computer and the folder of a failed cleanup out of a recording", async () => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, logsAfterDays: 2 },
  };
  state.report = preview(0);
  state.run.mockResolvedValue(
    AsyncResult.success({ entries: [{ outcome: "failed", reason: "/work/secret is in use." }] }),
  );
  vi.mocked(toastManager.add).mockClear();
  await render();
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Delete now",
  )!;
  await act(async () => button.click());
  const notice = vi.mocked(toastManager.add).mock.calls[0]![0] as {
    title: string;
    data?: { whenNamesHidden: object };
  };
  expect(notice.title).toBe("Cleanup failed on Machine");
  const { title, description } = { ...notice, ...notice.data?.whenNamesHidden } as {
    title: string;
    description: string;
  };
  expect(title + description).not.toMatch(/Machine|secret/);
});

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

it("takes only the full path of a folder for new worktrees, and keeps a wrong one to be corrected", async () => {
  state.worktreesDirectory = true;
  await render();
  const input = container.querySelector<HTMLInputElement>("[aria-label='Worktree location']")!;
  const type = (text: string) =>
    act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
    });

  for (const wrong of ["worktrees", "../worktrees", "$HOME/worktrees", "/", "D:\\"]) {
    await type(wrong);
    expect(container.querySelector("[role=alert]")!.textContent).toBe(
      "Not saved. Enter the full path of a folder, such as ~/worktrees.",
    );
    expect(input.value).toBe(wrong);
  }
  expect(state.update).not.toHaveBeenCalled();

  for (const right of ["~/worktrees", "/data/worktrees ", "D:\\worktrees"]) {
    await type(right);
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(state.update).toHaveBeenLastCalledWith({ worktreesDirectory: right.trim() });
  }

  await type("worktrees");
  await type("");
  expect(container.querySelector("[role=alert]")).toBeNull();
});

it.each([true, false])(
  "keeps refused worktree folders on their own computer (remount: %s)",
  async (remount) => {
    state.worktreesDirectory = true;
    const location = () =>
      container.querySelector<HTMLInputElement>("[aria-label='Worktree location']")!;
    await render(remount ? state.computers[0] : undefined);
    await act(async () => {
      const input = location();
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "relative",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
    });
    state.computers = ["other"];
    state.settings = { ...state.settings, worktreesDirectory: "/other" };
    await render(remount ? state.computers[0] : undefined);
    expect(location().value).toBe("/other");
    expect(container.querySelector("[role=alert]")).toBeNull();
    state.computers = ["env"];
    await render(remount ? state.computers[0] : undefined);
    expect(location().value).toBe("relative");
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    expect(state.update).not.toHaveBeenCalled();
  },
);

it("accepts exact paths in the worktree and leaves invalid paths for correction", async () => {
  await render();
  const input = container.querySelector<HTMLInputElement>(
    "[aria-label='Keep worktrees containing']",
  )!;
  const type = (value: string) =>
    act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
    });
  for (const wrong of ["../db", "/db", "*.db", "one/../other", "C:\\file", ".env,,db", "a\0b"]) {
    await type(wrong);
    expect(input.value).toBe(wrong);
    expect(input.getAttribute("aria-invalid")).toBe("true");
  }
  expect(state.update).not.toHaveBeenCalled();
  await type(".env, data/local.db");
  expect(state.update).toHaveBeenCalledWith({
    storageCleanup: { keptPaths: ".env, data/local.db" },
  });
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, keptPaths: "*.env" },
  };
  await render();
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(container.querySelector("[role=alert]")?.textContent).toContain(
    "Use paths from the worktree root",
  );
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, keptPaths: ".env, data/local.db" },
  };
  await render();
  await type("");
  expect(state.update).toHaveBeenLastCalledWith({ storageCleanup: { keptPaths: "" } });
});

it("says what Delete now deletes on each computer before it is pressed", async () => {
  state.computers = ["env", "other"];
  state.other = state.settings;
  state.settings = {
    ...state.settings,
    storageCleanup: {
      ...state.settings.storageCleanup,
      worktreeOnMerge: true,
      worktreeAfterDays: 30,
      logsAfterDays: 1,
    },
    projectSettingsOverrides: {
      shop: {
        worktreeCleanup: {
          mode: "custom",
          rules: { ...state.settings.storageCleanup, worktreeUnchanged: true },
        },
      },
    },
  } as never;
  await render();
  expect(container.textContent).toContain(
    "Deletes merged worktrees, worktrees inactive for 30 days, rotated logs older than 1 day, and worktrees by the own rules of 1 project.",
  );
  expect(container.textContent).toContain("No rule is on.");
});

it.each([
  [[], []],
  [["env"], ["env"]],
  [["env", "other"], ["env"]],
  [["other", "viewer"], []],
  [
    ["env", "other", "away", "viewer", "older", "work"],
    ["env", "work"],
  ],
] as const)(
  "only runs Delete now on named computers with an active rule (%j)",
  async (computers, expected) => {
    state.computers = [...computers];
    state.other = state.settings;
    state.settings = {
      ...state.settings,
      storageCleanup: { ...state.settings.storageCleanup, logsAfterDays: 2 },
    };
    state.run.mockResolvedValue({ _tag: "Success", value: { entries: [] } });
    const button = await render();
    if (computers.length === 0) {
      expect(button).toBeUndefined();
      return;
    }
    expect(button.disabled).toBe(expected.length === 0);
    await act(async () => button.click());
    expect(state.run.mock.calls.map(([request]) => request.environmentId)).toEqual(expected);
    if (computers.length === 6) {
      expect(container.textContent).toContain("viewer: Read-only");
      expect(container.textContent).toContain("older: Update SSHCode");
    }
  },
);
