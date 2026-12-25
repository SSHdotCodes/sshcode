// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectReadFileError,
  type ProjectReadFileResult,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Annotations = ReadonlyArray<{ lineNumber: number }>;
interface FileProps {
  file: { contents: string };
  lineAnnotations?: Annotations;
  editorOptions: { onFocus: () => void };
  options: {
    themeType: string;
    onLineSelectionEnd: (range: { start: number; end: number } | null) => void;
  };
  onEditChange: (event: unknown) => void;
  renderAnnotation: (annotation: unknown) => ReactNode;
}

const mocks = vi.hoisted(() => ({
  file: null as unknown,
  tasks: undefined as undefined | ((input: { markerOffset: number; checked: boolean }) => void),
  readFile: null as unknown,
  optimisticFile: null as unknown,
  write: vi.fn(),
  /** One object for as long as the same editor is on screen. */
  editor: null as unknown,
  theme: null as unknown as { setState: (theme: "light" | "dark") => void },
}));

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("~/hooks/useTheme", async (original) => {
  const { create } = await import("zustand");
  const useStore = create<{ theme: "light" | "dark" }>(() => ({ theme: "light" }));
  mocks.theme = { setState: (theme) => useStore.setState({ theme }) };
  return {
    ...(await original<object>()),
    useResolvedTheme: () => useStore((state) => state.theme),
  };
});
vi.mock("@pierre/diffs/react", () => ({
  EditProvider: ({ children }: { children: ReactNode }) => children,
  Virtualizer: ({ children }: { children: ReactNode }) => children,
  useWorkerPool: () => undefined,
  // Like the real one, which keys its annotations by position.
  File: (props: FileProps) => {
    const [editor] = useState(() => ({}));
    mocks.editor = editor;
    mocks.file = props;
    return props.lineAnnotations?.map((annotation, index) => (
      // oxlint-disable-next-line react/no-array-index-key -- As in the real one.
      <div key={index}>{props.renderAnnotation(annotation)}</div>
    ));
  },
}));
vi.mock("../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./FileMarkdownPreview", () => ({
  FileMarkdownPreview: (props: { onTaskListChange?: typeof mocks.tasks }) => {
    mocks.tasks = props.onTaskListChange;
    return null;
  },
}));
vi.mock("./FileBrowserPanel", () => ({ default: () => null }));
vi.mock("./FileBreadcrumbs", () => ({ FileBreadcrumbs: () => null }));
vi.mock("~/components/chat/OpenInPicker", () => ({ OpenInPicker: () => null }));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<object>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("~/state/environments", async (original) => ({
  ...(await original<object>()),
  useConnectedEnvironmentIds: () => ["computer"],
}));
vi.mock("~/state/projects", async (original) => {
  const actual = await original<{ projectEnvironment: object }>();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      readFile: () => mocks.readFile,
      optimisticFile: () => mocks.optimisticFile,
      writeFile: "writeFile",
    },
  };
});
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => async (request: unknown) => {
    if (command === "writeFile") mocks.write(request);
    return AsyncResult.success({ relativePath: "" });
  },
}));

import { useComposerDraftStore } from "~/composerDraftStore";
import { setLocalStorageItem } from "~/hooks/useLocalStorage";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import FilePreviewPanel from "./FilePreviewPanel";

const environmentId = EnvironmentId.make("computer");
const threadRef = { environmentId, threadId: ThreadId.make("chat") };
let root: Root;
let container: HTMLDivElement;

const show = (relativePath: string, file: Partial<ProjectReadFileResult>) => {
  mocks.optimisticFile = Atom.make(null);
  mocks.readFile = Atom.make(
    AsyncResult.success<ProjectReadFileResult>({
      relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      ...file,
    }),
  );
  return showAgain(relativePath);
};
/** Draws the panel with what `mocks.readFile` holds. */
const showAgain = (relativePath: string) =>
  act(async () =>
    root.render(
      <AppAtomRegistryProvider>
        <FilePreviewPanel
          environmentId={environmentId}
          cwd="/repo"
          projectName="repo"
          relativePath={relativePath}
          threadRef={threadRef}
          composerDraftTarget={threadRef}
          keybindings={[]}
          availableEditors={[]}
          revealLine={null}
          revealRequestId={0}
          onOpenFile={() => {}}
          onPendingChange={() => {}}
          selectedFilePending={false}
          workspaceMutationId={null}
        />
      </AppAtomRegistryProvider>,
    ),
  );
/** An agent saves the open file. */
const changeOnDisk = (relativePath: string, contents: string) =>
  act(async () =>
    appAtomRegistry.set(
      mocks.readFile as Atom.Writable<unknown>,
      AsyncResult.success({
        relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
      }),
    ),
  );
const file = () => mocks.file as FileProps;
const comments = () => useComposerDraftStore.getState().getComposerDraft(threadRef)?.reviewComments;
const typeComment = (text: string) =>
  act(async () => {
    const box = container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (label: string) =>
  act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === label || button.ariaLabel === label)!
      .click(),
  );
const comment = async (line: number, text: string) => {
  await act(async () => file().options.onLineSelectionEnd({ start: line, end: line }));
  await typeComment(text);
};
/** What the editor reports after a key press. */
const typeInFile = (contents: string) =>
  act(async () => {
    file().editorOptions.onFocus();
    file().onEditChange({
      file: { contents },
      editor: { getEditState: () => undefined },
      lineAnnotations: file().lineAnnotations,
    });
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  mocks.write.mockReset();
  mocks.tasks = undefined;
  mocks.theme.setState("light");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  vi.unstubAllGlobals();
});

it("does not bring a comment back into the message box once it was sent or taken out there", async () => {
  await show("notes.ts", { contents: "one\ntwo\nthree\n" });
  await comment(2, "Rename this");
  await press("Comment");
  expect(comments()).toMatchObject([{ text: "Rename this", diff: "two" }]);

  // Still in the message box: it follows the code it is about.
  await typeInFile("one\ntwo!\nthree\n");
  expect(comments()).toMatchObject([{ text: "Rename this", diff: "two!" }]);

  await act(async () => useComposerDraftStore.getState().setReviewComments(threadRef, []));
  expect(container.textContent).not.toContain("Rename this");
  await typeInFile("one\ntwo!!\nthree\n");
  expect(comments() ?? []).toEqual([]);
});

it("keeps a half-written comment while another comment above it goes away", async () => {
  await show("notes.ts", { contents: "one\ntwo\nthree\n" });
  await comment(1, "First");
  await press("Comment");
  await comment(3, "Half wri");
  await press("Delete comment");
  expect(container.querySelector("textarea")!.value).toBe("Half wri");
  await press("Comment");
  expect(comments()).toMatchObject([{ text: "Half wri", diff: "three" }]);

  await comment(2, "");
  expect(container.querySelector("textarea")!.value).toBe("");
});

it("keeps a half-written comment while another tab is open, without taking the focus", async () => {
  await show("notes.ts", { contents: "one\ntwo\nthree\n" });
  await comment(2, "Half wri");
  await show("other.ts", { contents: "one\ntwo\nthree\n" });
  expect(container.querySelector("textarea")).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(container);
  await show("notes.ts", { contents: "one\ntwo\nthree\n" });
  await act(() => new Promise((done) => requestAnimationFrame(done)));
  expect(container.querySelector("textarea")!.value).toBe("Half wri");
  expect(document.activeElement).toBe(document.body);
  await press("Comment");
  expect(comments()).toMatchObject([{ text: "Half wri", diff: "two" }]);

  await show("other.ts", { contents: "one\ntwo\nthree\n" });
  await show("notes.ts", { contents: "one\ntwo\nthree\n" });
  expect(container.querySelector("textarea")).toBeNull();
});

it("keeps a half-written comment, on its line, while an agent changes the file", async () => {
  await show("notes.ts", { contents: "one\ntwo\nthree\n" });
  await comment(3, "Half wri");
  await changeOnDisk("notes.ts", "new\none\ntwo\nthree\n");
  expect(file().lineAnnotations).toMatchObject([{ lineNumber: 4 }]);

  // Also while another tab is open.
  await show("other.ts", { contents: "" });
  await show("notes.ts", { contents: "new\nnew\none\ntwo\nthree\n" });
  expect(file().lineAnnotations).toMatchObject([{ lineNumber: 5 }]);
  await press("Comment");
  expect(comments()).toMatchObject([{ text: "Half wri", rangeLabel: "L5", diff: "three" }]);
  await changeOnDisk("notes.ts", "one\ntwo\nthree\n");
  expect(container.textContent).toContain("Half wri");

  await comment(3, "Another");
  await changeOnDisk("notes.ts", "one");
  expect(container.querySelector("textarea")!.value).toBe("Another");
  await press("Cancel");
});

it("shows a file's comments again when the file is opened again, on their lines", async () => {
  await show("notes.ts", { contents: "one\ntwo\nthree\n" });
  await comment(3, "Rename this");
  await press("Comment");
  await comment(1, "Say more");
  await press("Comment");

  await show("other.ts", { contents: "one\ntwo\nthree\n" });
  expect(file().lineAnnotations).toEqual([]);
  // An agent changed the first line meanwhile and added one.
  await show("notes.ts", { contents: "new\none!\ntwo\nthree\n" });
  expect(file().lineAnnotations).toMatchObject([{ lineNumber: 4 }]);
  expect(container.textContent).toContain("Rename this");

  await typeInFile("new\none!\ntwo\nthree!\n");
  expect(comments()).toMatchObject([
    { text: "Say more", rangeLabel: "L1", diff: "one" },
    { text: "Rename this", rangeLabel: "L4", diff: "three!" },
  ]);
  await press("Delete comment");
  expect(comments()).toMatchObject([{ text: "Say more" }]);
});

it.each([
  ["a rendered document", "notes.md", '[data-slot="scroll-area-viewport"]'],
  ["a table", "rows.csv", "div.overflow-auto:has(> table)"],
])("opens %s again where it was left", async (_name, path, selector) => {
  setLocalStorageItem("t3code.renderMarkdown", true, Schema.Boolean);
  const areas = () => container.querySelectorAll<HTMLElement>(selector);
  await show(path, { contents: "a,b\n1,2\n" });
  areas().item(areas().length - 1).scrollTop = 480;
  await show("other.ts", { contents: "" });
  await show(path, { contents: "a,b\n1,2\n" });
  expect(areas().item(areas().length - 1).scrollTop).toBe(480);
});

it("keeps the reader's place in a file it only shows while that file grows", async () => {
  await show("/var/log/build.log", { contents: "one\n" });
  const { editor } = mocks;
  await changeOnDisk("/var/log/build.log", "one\ntwo\n");
  expect(file().file.contents).toBe("one\ntwo\n");
  expect(mocks.editor).toBe(editor);

  await show("/var/log/other.log", { contents: "one\n" });
  expect(mocks.editor).not.toBe(editor);
});

it("says that an open file is no longer on disk, and stops saying so when it is back", async () => {
  await show("notes.ts", { contents: "one\ntwo\n" });
  const notice = () => container.querySelector('[role="status"]')?.textContent;
  const failToRead = (operation: "realpath-target" | "open") => {
    const atom = mocks.readFile as Atom.Writable<AsyncResult.AsyncResult<unknown, unknown>>;
    const error = new ProjectReadFileError({
      cwd: "/repo",
      relativePath: "notes.ts",
      failure: "operation_failed",
      operation,
    });
    return act(async () =>
      appAtomRegistry.set(
        atom,
        AsyncResult.failureWithPrevious(Cause.fail(error), {
          previous: Option.some(appAtomRegistry.get(atom)),
        }),
      ),
    );
  };
  expect(notice()).toBeUndefined();
  await failToRead("realpath-target");
  expect(file().file.contents).toBe("one\ntwo\n");
  expect(notice()).toBe("This file was deleted or moved. What you see here is no longer on disk.");
  await failToRead("open");
  expect(notice()).toMatch(/could not be read.* may be out of date/);
  await changeOnDisk("notes.ts", "one\n");
  expect(notice()).toBeUndefined();
});

it("never saves the first part of a long Markdown file over the whole file", async () => {
  setLocalStorageItem("t3code.renderMarkdown", true, Schema.Boolean);
  await show("todo.md", { contents: "- [ ] one\n", byteLength: 5_000_000, truncated: true });
  expect(container.textContent).toContain("Preview limited to the first 1 MB");
  expect(mocks.tasks).toBeUndefined();

  await show("short.md", { contents: "- [ ] one\n", byteLength: 10 });
  expect(mocks.tasks).toBeDefined();
});

it("goes on with the same editor when the interface turns dark while someone types", async () => {
  await show("notes.ts", { contents: "one\ntwo\n" });
  await typeInFile("one!\ntwo\n");
  const editor = mocks.editor;
  await act(async () => mocks.theme.setState("dark"));
  expect(file().options.themeType).toBe("dark");
  expect(mocks.editor).toBe(editor);
});

it("reads a file that could not be read once more, without closing its panel", async () => {
  await show("notes.ts", { contents: "one\n" });
  const failing = Atom.make(
    AsyncResult.failure(
      Cause.fail(
        new ProjectReadFileError({
          cwd: "/repo",
          relativePath: "notes.ts",
          failure: "operation_failed",
          operation: "realpath-target",
        } as ConstructorParameters<typeof ProjectReadFileError>[0]),
      ),
    ),
  );
  mocks.readFile = failing;
  const reread = vi.spyOn(appAtomRegistry, "refresh");
  await act(async () => root.render(null));
  await showAgain("notes.ts");
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  reread.mockClear();
  await press("Try again");
  expect(reread).toHaveBeenCalledWith(failing);
});
