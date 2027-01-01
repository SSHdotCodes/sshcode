// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectChangeEntryError,
  type ProjectChangeEntryFailure,
  type ProjectChangeEntryInput,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

type Change = ProjectChangeEntryInput["change"];
interface Toast {
  title: ReactNode;
  description?: string;
  actionProps?: { onClick: () => void };
}
const mock = vi.hoisted(() => ({
  hidden: false,
  unsaved: [] as string[],
  ids: 0,
  send: vi.fn(),
  add: vi.fn(),
  close: vi.fn(),
  shells: new Map<string, { projectId: string; worktreePath: string | null }>(),
}));
vi.mock("~/hooks/usePrivacyMode", async () => ({
  usePrivacyLabel: () => (kind: "File", path: string, name: string) =>
    privacyLabel(mock.hidden, kind, path, name),
  privateNameNow: (kind: "File", path: string, name: string) =>
    privacyLabel(mock.hidden, kind, path, name),
}));
import { privacyLabel } from "@t3tools/client-runtime/privacy";
vi.mock("~/lib/utils", () => ({ randomUUID: () => `id-${(mock.ids += 1)}` }));
vi.mock("~/components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: mock.add, close: mock.close },
}));
vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: { get: (atom: unknown) => atom } }));
vi.mock("~/state/projects", () => ({
  projectEnvironment: { changeEntry: { permissionAtom: () => true } },
}));
vi.mock("~/state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => ({ projectFileChanges: true, scratchWorkspaceRoot: "/data/scratch" }),
  },
}));
vi.mock("~/state/entities", () => ({
  readThreadShell: ({ threadId }: { threadId: string }) => mock.shells.get(threadId) ?? null,
  readProject: () => ({ workspaceRoot: "/work" }),
}));
vi.mock("./projectFilesQueryState", () => ({
  unsavedProjectFilePaths: () => mock.unsaved,
  refreshProjectFileQuery: () => {},
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: async (_registry: unknown, _command: unknown, target: { input: unknown }) =>
    mock.send((target.input as ProjectChangeEntryInput).change),
}));
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";
import {
  canChangeEntries,
  changeEntry,
  deleteEntry,
  lastDeletedEntry,
  restoreEntry,
} from "./projectEntryChanges";

const place = {
  environmentId: EnvironmentId.make("computer"),
  cwd: "/work",
  threadId: ThreadId.make("chat"),
};
const refuse = (failure: ProjectChangeEntryFailure) => () =>
  AsyncResult.failure(Cause.fail(ProjectChangeEntryError.because(failure)));
const noAnswer = () => AsyncResult.failure(Cause.fail({ _tag: "SendTimeoutError" }));
const toast = () => mock.add.mock.lastCall![0] as Toast;
async function visibleToastTitle() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(toast().title));
    return host.textContent;
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve));

beforeEach(() => {
  mock.shells.clear();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useRightPanelStore.setState({ byThreadKey: {} });
  mock.hidden = false;
  mock.unsaved = [];
  mock.ids = 0;
  localStorage.clear();
  vi.clearAllMocks();
  mock.send.mockReset();
  mock.send.mockImplementation((change: Change) => ({
    _tag: "Success",
    value: { path: change.kind === "move" ? change.to : change.path },
  }));
});

it("offers no changes in the folder that holds the folders of chats without a project", () => {
  const offeredIn = (cwd: string) => canChangeEntries(place.environmentId, cwd);
  expect(offeredIn("/work")).toBe(true);
  expect(offeredIn("/data/scratch")).toBe(false);
  expect(offeredIn("/data/scratch/2026-12-28-a-chat")).toBe(true);
});

it("saves what was typed before a file or its folder is renamed", async () => {
  const moveFile = vi.spyOn(useRightPanelStore.getState(), "moveFile");
  mock.unsaved = ["src/app.ts"];
  const order: string[] = [];
  const save = (event: Event) => {
    (event as CustomEvent).detail.waitUntil(
      settle().then(() => {
        order.push("saved");
        mock.unsaved = [];
      }),
    );
  };
  window.addEventListener("t3code:flush-pending-storage", save);
  mock.send.mockImplementationOnce((change: Extract<Change, { kind: "move" }>) => {
    order.push("renamed");
    return { _tag: "Success", value: { path: change.to } };
  });
  await changeEntry(place, { kind: "move", path: "src", to: "lib" });
  window.removeEventListener("t3code:flush-pending-storage", save);
  expect(order).toEqual(["saved", "renamed"]);
  expect(moveFile).toHaveBeenCalledWith(
    { environmentId: "computer", threadId: "chat" },
    "src",
    "lib",
  );
});

it("renames open tabs in the same folder across chats but leaves other worktrees and computers alone", async () => {
  const sibling = { environmentId: place.environmentId, threadId: ThreadId.make("other") };
  const remote = { ...sibling, environmentId: EnvironmentId.make("remote") };
  const separate = { ...sibling, threadId: ThreadId.make("separate") };
  mock.shells.set(sibling.threadId, { projectId: "project", worktreePath: null });
  mock.shells.set(separate.threadId, { projectId: "project", worktreePath: "/other" });
  const refs = [place, sibling, separate, remote];
  for (const ref of refs) useRightPanelStore.getState().openFile(ref, "src/app.ts");
  await changeEntry(place, { kind: "move", path: "src", to: "lib" });
  expect(
    refs.map(
      (ref) => selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref)?.id,
    ),
  ).toEqual(["file:lib/app.ts", "file:lib/app.ts", "file:src/app.ts", "file:src/app.ts"]);
});

it("moves unsent comments in other chats even after their file tabs close", async () => {
  const sibling = { environmentId: place.environmentId, threadId: ThreadId.make("other") };
  const separate = { ...sibling, threadId: ThreadId.make("separate") };
  const remote = { ...sibling, environmentId: EnvironmentId.make("remote") };
  mock.shells.set(sibling.threadId, { projectId: "project", worktreePath: null });
  mock.shells.set(separate.threadId, { projectId: "project", worktreePath: "/other" });
  const store = useComposerDraftStore.getState();
  const unsent = DraftId.make("new-chat");
  store.setProjectDraftThreadId(
    { environmentId: place.environmentId, projectId: ProjectId.make("project") },
    unsent,
    { threadId: ThreadId.make("draft") },
  );
  const targets = [sibling, unsent, separate, remote];
  const comment = buildFileReviewComment({
    id: "review",
    filePath: "src/app.ts",
    startLine: 1,
    endLine: 1,
    text: "Check this",
    contents: "one",
  });
  for (const target of targets) store.addReviewComment(target, comment);
  await changeEntry(place, { kind: "move", path: "src", to: "lib" });
  expect(
    targets.map((target) => store.getComposerDraft(target)?.reviewComments[0]?.filePath),
  ).toEqual(["lib/app.ts", "lib/app.ts", "src/app.ts", "src/app.ts"]);
});

it("touches nothing while words in it cannot be saved", async () => {
  mock.unsaved = ["src/app.ts"];
  for (const path of ["src/app.ts", "src"])
    expect(await changeEntry(place, { kind: "duplicate", path })).toEqual({
      error: "“app.ts” has an edit that is not saved yet. Try again after that.",
    });
  expect(mock.send).not.toHaveBeenCalled();
  // A folder whose name only begins the same is another one.
  expect(await changeEntry(place, { kind: "duplicate", path: "sr" })).toMatchObject({ path: "sr" });
});

const deletion = { kind: "delete", path: "docs/plan.md", deletedId: "id-1" };
const restoring = { ...deletion, kind: "restore" };

it("leaves the file in place when there is no room to save Undo for the next window", async () => {
  await deleteEntry(place, "earlier.txt", () => {});
  const earlier = lastDeletedEntry(place);
  mock.send.mockClear();
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("Storage full", "QuotaExceededError");
  });
  try {
    await deleteEntry(place, deletion.path, () => {});
    expect(mock.send).not.toHaveBeenCalled();
    expect(lastDeletedEntry(place)).toEqual(earlier);
    expect(toast()).toMatchObject({
      title: "“plan.md” was not deleted",
      description: expect.stringContaining("Undo"),
    });
  } finally {
    write.mockRestore();
  }
  await deleteEntry(place, deletion.path, () => {});
  expect(mock.send).toHaveBeenCalledTimes(1);
  expect(lastDeletedEntry(place)?.path).toBe(deletion.path);
});

it("still deletes, with Undo, when the kept list of deleted files cannot be read", async () => {
  // One entry of another version is enough.
  localStorage.setItem("t3code.deletedFiles", JSON.stringify([{ path: "old.txt" }]));
  vi.spyOn(console, "error").mockImplementation(() => {});
  await deleteEntry(place, deletion.path, () => {});
  expect(mock.send).toHaveBeenCalledExactlyOnceWith(deletion);
  expect(lastDeletedEntry(place)?.path).toBe(deletion.path);
});

it("takes down only the notice for the deletion undone in another window", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  try {
    mock.add.mockReturnValueOnce("first-notice").mockReturnValueOnce("second-notice");
    await deleteEntry(place, "first.txt", () => {});
    const first = toast();
    await deleteEntry(place, "second.txt", () => {});
    const second = toast();
    const kept = lastDeletedEntry(place)!;
    await act(async () => root.render(createElement(Fragment, null, first.title, second.title)));
    expect(mock.close).not.toHaveBeenCalled();
    await act(async () => {
      const key = "t3code.deletedFiles";
      localStorage.setItem(key, JSON.stringify([kept]));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    expect(mock.close).toHaveBeenCalledExactlyOnceWith("first-notice");
    expect(lastDeletedEntry(place)).toEqual(kept);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("puts a deleted file back once, and keeps offering it while that fails", async () => {
  await deleteEntry(place, "docs/plan.md", () => {});
  expect(await visibleToastTitle()).toBe("Deleted “plan.md”");
  const undo = toast().actionProps!.onClick;

  mock.send.mockImplementationOnce(refuse("exists"));
  undo();
  await settle();
  expect(toast()).toMatchObject({
    title: "“plan.md” was not put back",
    description: "Something else has its name now. Rename that first, then undo the delete again.",
  });
  expect(lastDeletedEntry(place)?.path).toBe("docs/plan.md");

  mock.send.mockClear();
  mock.add.mockClear();
  undo();
  undo();
  await settle();
  expect(mock.send.mock.calls).toEqual([[restoring]]);
  // The second click of a double click must not ask for one more try.
  expect(mock.add).not.toHaveBeenCalled();
  expect(lastDeletedEntry(place)).toBeUndefined();
});

it("offers a delete without an answer to be taken back, and not one that was refused", async () => {
  mock.send.mockImplementationOnce(refuse("failed"));
  await deleteEntry(place, "docs/plan.md", () => {});
  expect(lastDeletedEntry(place)).toBeUndefined();

  mock.send.mockImplementationOnce(noAnswer);
  await deleteEntry(place, "docs/plan.md", () => {});
  expect(toast().title).toBe("The computer did not answer");
  const kept = lastDeletedEntry(place)!;
  expect(mock.send).toHaveBeenLastCalledWith({ ...deletion, deletedId: kept.deletedId });
  // Another project has its own.
  expect(lastDeletedEntry({ ...place, cwd: "/other" })).toBeUndefined();

  // It never happened: the offer goes.
  mock.send.mockImplementationOnce(refuse("gone"));
  await restoreEntry(place, kept, () => {});
  expect(lastDeletedEntry(place)).toBeUndefined();
});

it.each([
  ["interrupted", Cause.interrupt(), "The computer did not answer"],
  ["unreadable", Cause.fail({ _tag: "SchemaError" }), "The answer could not be read"],
] as const)(
  "keeps Undo when the reply is %s after the file was deleted",
  async (_why, cause, title) => {
    mock.send.mockResolvedValueOnce(AsyncResult.failure(cause));
    await deleteEntry(place, deletion.path, () => {});
    expect(toast().title).toBe(title);
    const entry = lastDeletedEntry(place)!;
    expect(entry.path).toBe(deletion.path);
    await restoreEntry(place, entry, () => {});
    expect(mock.send).toHaveBeenLastCalledWith({ ...deletion, kind: "restore" });
    expect(lastDeletedEntry(place)).toBeUndefined();
  },
);

it("does not call a change without an answer undone", async () => {
  mock.send.mockImplementationOnce(noAnswer);
  expect(await changeEntry(place, { kind: "duplicate", path: "a" })).toMatchObject({
    error: "The computer did not answer. Look in the list before you try again.",
  });
});

it("keeps Undo across a reload while the computer has not answered", async () => {
  await deleteEntry(place, "docs/plan.md", () => {});
  const entry = lastDeletedEntry(place)!;
  let answer!: (value: unknown) => void;
  mock.send.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  const pending = restoreEntry(place, entry, () => {});
  const atReload = lastDeletedEntry(place);
  answer(refuse("exists")());
  await pending;
  expect(atReload).toEqual(entry);
  expect(lastDeletedEntry(place)).toEqual(entry);
});

it("an early Undo cannot forget a deletion that has not reached the computer yet", async () => {
  let answer!: (reply: unknown) => void;
  mock.send
    .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    .mockImplementationOnce(refuse("gone"));
  const pending = deleteEntry(place, deletion.path, () => {});
  const entry = lastDeletedEntry(place)!;
  await restoreEntry(place, entry, () => {});
  answer({ _tag: "Success", value: { path: deletion.path } });
  await pending;
  expect(mock.send.mock.calls).toEqual([[deletion]]);
  expect(lastDeletedEntry(place)).toEqual(entry);
  mock.send.mockReset().mockResolvedValue({ _tag: "Success", value: { path: deletion.path } });
  await restoreEntry(place, entry, () => {});
  expect(mock.send).toHaveBeenCalledWith(restoring);
  expect(lastDeletedEntry(place)).toBeUndefined();
});

it("names a deleted file privately and restores the same file", async () => {
  mock.hidden = true;
  await deleteEntry(place, deletion.path, () => {});
  expect(await visibleToastTitle()).toMatch(/^Deleted “File [a-z0-9]{7}”$/);
  await restoreEntry(place, lastDeletedEntry(place)!, () => {});
  expect(mock.send).toHaveBeenLastCalledWith(restoring);
});
