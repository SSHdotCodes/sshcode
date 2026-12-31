import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, StrictMode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { writeFile, confirmFile, readScope, getUnsavedFile, connectedIds } = vi.hoisted(() => ({
  connectedIds: vi.fn(),
  writeFile: vi.fn(),
  confirmFile: vi.fn(),
  readScope: vi.fn(),
  getUnsavedFile: vi.fn(),
}));
vi.mock("~/state/environments", () => ({
  readConnectedEnvironmentIds: connectedIds,
  useConnectedEnvironmentIds: connectedIds,
}));
vi.mock("~/state/projects", () => ({ projectEnvironment: { writeFile: {} } }));
vi.mock("~/state/session", () => ({
  readEnvironmentScope: readScope,
  useEnvironmentScope: readScope,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => writeFile }));
vi.mock("./projectFilesQueryState", () => ({
  checkBeforeFileSave: () => false,
  clearProjectFileQueryData: vi.fn(),
  confirmProjectFileQueryData: confirmFile,
  getProjectFileContentsSent: () => new Set<string>(),
  getProjectFileWriteCondition: () => ({}),
  getUnsavedProjectFileQueryData: getUnsavedFile,
  keepProjectFileQueryData: vi.fn(),
  rebaseProjectFileQueryData: vi.fn(),
  setProjectFileBase: vi.fn(),
}));

import { setMarkdownTaskChecked } from "./filePreviewMode";
import { useFileSaveCoordinator } from "./useFileSaveCoordinator";

const environmentId = EnvironmentId.make("save-lifecycle-audit");
const onPendingChange = vi.fn();
const defaultProps = {
  environmentId,
  cwd: "/workspace",
  relativePath: "file.txt",
  onPendingChange,
};
let renderer: ReactTestRenderer | null;

function ChangeSource(_props: { onChange: (contents: string) => void }) {
  return null;
}

function FileSurface(props: Parameters<typeof useFileSaveCoordinator>[0]) {
  const coordinator = useFileSaveCoordinator(props);
  return (
    <ChangeSource
      onChange={(contents) => {
        // The editor puts its draft in the file query before it schedules the save.
        getUnsavedFile.mockReturnValue({ contents });
        coordinator.change(contents);
      }}
    />
  );
}

function mount(props = defaultProps) {
  act(() => {
    renderer = create(
      <StrictMode>
        <FileSurface {...props} />
      </StrictMode>,
    );
  });
}

function changeHandler(): (contents: string) => void {
  return renderer!.root.findByType(ChangeSource).props.onChange;
}

beforeEach(() => {
  renderer = null;
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  confirmFile.mockReset();
  readScope.mockReset().mockReturnValue(true);
  connectedIds.mockReset().mockReturnValue([environmentId, "other-environment"]);
  getUnsavedFile.mockReset().mockReturnValue(null);
  onPendingChange.mockReset();
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("file-save React lifecycle", () => {
  it("persists editor model changes after StrictMode setup replay", async () => {
    mount();
    changeHandler()("AUDIT7907NATIVE\n");
    expect(onPendingChange).toHaveBeenCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "file.txt",
        contents: "AUDIT7907NATIVE\n",
        resendAfterSocketLoss: true,
      },
    });
    expect(confirmFile).toHaveBeenCalledExactlyOnceWith(
      environmentId,
      "/workspace",
      "file.txt",
      "AUDIT7907NATIVE\n",
    );
    expect(onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("persists rendered Markdown task changes after StrictMode setup replay", async () => {
    mount({ ...defaultProps, relativePath: "README.md" });
    const nextContents = setMarkdownTaskChecked("- [ ] task\n", 2, true);
    changeHandler()(nextContents);
    await vi.advanceTimersByTimeAsync(500);
    expect(writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "README.md",
        contents: "- [x] task\n",
        resendAfterSocketLoss: true,
      },
    });
  });

  it("saves an edit made just before the app quits, which waits for it", async () => {
    let saved = (_result: unknown) => {};
    writeFile.mockReturnValue(new Promise((resolve) => (saved = resolve)));
    mount();
    changeHandler()("typed just now");
    const waits: Promise<unknown>[] = [];
    const detail = { waitUntil: (save: Promise<unknown>) => waits.push(save) };
    window.dispatchEvent(new CustomEvent("t3code:flush-pending-storage", { detail }));
    expect(writeFile).toHaveBeenCalledOnce();
    let quit = false;
    void Promise.all(waits).then(() => (quit = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(quit).toBe(false);
    saved(AsyncResult.success(undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(quit).toBe(true);
  });

  it("saves an edit made just before the page is loaded again", async () => {
    mount();
    changeHandler()("typed just now");
    window.dispatchEvent(new Event("beforeunload"));
    expect(writeFile).toHaveBeenCalledOnce();
  });

  it("keeps the debounce across rerenders of the same file", async () => {
    mount();
    changeHandler()("first");
    await vi.advanceTimersByTimeAsync(300);
    act(() =>
      renderer!.update(
        <StrictMode>
          <FileSurface {...defaultProps} />
        </StrictMode>,
      ),
    );
    changeHandler()("latest");
    await vi.advanceTimersByTimeAsync(499);
    expect(writeFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile.mock.calls[0]![0].input.contents).toBe("latest");
  });

  it("flushes on unmount and ignores a retired editor callback", async () => {
    mount();
    const retiredChange = changeHandler();
    retiredChange("pending edit");
    await act(async () => renderer!.unmount());
    renderer = null;
    retiredChange("stale editor contents");
    await vi.runAllTimersAsync();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile.mock.calls[0]![0].input.contents).toBe("pending edit");
  });

  it.each([false, true])(
    "keeps edits pending after permission is revoked before a React update (unmount: %s)",
    async (unmount) => {
      mount();
      changeHandler()("pending edit");
      readScope.mockReturnValue(false);
      if (unmount) {
        await act(async () => renderer!.unmount());
        renderer = null;
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(writeFile).not.toHaveBeenCalled();
      expect(confirmFile).not.toHaveBeenCalled();
      expect(onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    },
  );

  it("resumes an unsaved draft when write permission returns after effect replay", async () => {
    readScope.mockReturnValue(false);
    getUnsavedFile.mockReturnValue({ contents: "pending draft" });
    mount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writeFile).not.toHaveBeenCalled();

    readScope.mockReturnValue(true);
    act(() =>
      renderer!.update(
        <StrictMode>
          <FileSurface {...defaultProps} />
        </StrictMode>,
      ),
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "file.txt",
        contents: "pending draft",
        resendAfterSocketLoss: true,
      },
    });
    expect(onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("saves an edit that failed while the computer was away once it is connected again", async () => {
    mount();
    writeFile.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("not connected"))));
    changeHandler()("typed during a restart");
    getUnsavedFile.mockReturnValue({ contents: "typed during a restart" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    const rerender = () =>
      act(() =>
        renderer!.update(
          <StrictMode>
            <FileSurface {...defaultProps} />
          </StrictMode>,
        ),
      );
    connectedIds.mockReturnValue([]);
    rerender();
    writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writeFile).not.toHaveBeenCalled();

    connectedIds.mockReturnValue([environmentId]);
    rerender();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writeFile).toHaveBeenCalledOnce();
    expect(writeFile.mock.calls[0]![0].input.contents).toBe("typed during a restart");
    expect(onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("recovers an existing draft once after StrictMode setup replay", async () => {
    getUnsavedFile.mockReturnValue({ contents: "reopened draft" });
    mount();
    await vi.runAllTimersAsync();
    expect(writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "file.txt",
        contents: "reopened draft",
        resendAfterSocketLoss: true,
      },
    });
    expect(onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it.each([
    { relativePath: "other.txt" },
    { cwd: "/other-workspace" },
    { environmentId: EnvironmentId.make("other-environment") },
  ])("retires callbacks when the file identity changes: %j", async (change) => {
    mount();
    const retiredChange = changeHandler();
    retiredChange("old file edit");
    const nextProps = { ...defaultProps, ...change };
    act(() =>
      renderer!.update(
        <StrictMode>
          <FileSurface {...nextProps} />
        </StrictMode>,
      ),
    );
    retiredChange("stale editor contents");
    changeHandler()("new file edit");
    await vi.runAllTimersAsync();
    expect(writeFile.mock.calls.map(([request]) => request)).toEqual([
      {
        environmentId,
        input: {
          cwd: "/workspace",
          relativePath: "file.txt",
          contents: "old file edit",
          resendAfterSocketLoss: true,
        },
      },
      {
        environmentId: nextProps.environmentId,
        input: {
          cwd: nextProps.cwd,
          relativePath: nextProps.relativePath,
          contents: "new file edit",
          resendAfterSocketLoss: true,
        },
      },
    ]);
  });

  it("does not reactivate a retired callback when the same file mounts again", async () => {
    mount();
    const retiredChange = changeHandler();
    await act(async () => renderer!.unmount());
    renderer = null;
    mount();
    retiredChange("stale contents");
    changeHandler()("current contents");
    await vi.runAllTimersAsync();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile.mock.calls[0]![0].input.contents).toBe("current contents");
  });
});
