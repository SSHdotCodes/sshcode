import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../hooks/useSettings";
import { EnvironmentId, type ProjectScript } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, StrictMode, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("./ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
  DialogDescription: "p",
  DialogFooter: "footer",
  DialogHeader: "header",
  DialogPanel: "section",
  DialogPopup: "section",
  DialogTitle: "h2",
}));
vi.mock("./ui/alert-dialog", () => ({
  AlertDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? children : null,
  AlertDialogClose: "button",
  AlertDialogDescription: "p",
  AlertDialogFooter: "footer",
  AlertDialogHeader: "header",
  AlertDialogPopup: "section",
  AlertDialogTitle: "h2",
}));
vi.mock("./ui/button", () => ({ Button: "button" }));
vi.mock("./ui/input", () => ({ Input: "input" }));
vi.mock("./ui/label", () => ({ Label: "label" }));
vi.mock("./ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => children,
  PopoverPopup: () => null,
  PopoverTrigger: "button",
}));
vi.mock("./ui/switch", () => ({ Switch: "input" }));
vi.mock("./ui/textarea", () => ({ Textarea: "textarea" }));

import {
  EMPTY_PROJECT_SCRIPT_INPUT,
  ProjectScriptEditorDialog,
  type ProjectScriptActionResult,
  type ProjectScriptEditorRequest,
} from "./projectScriptEditor";

const onSubmit = vi.fn<Parameters<typeof ProjectScriptEditorDialog>[0]["onSubmit"]>();
const onClose = vi.fn();
const onDelete = vi.fn();
let renderer: ReactTestRenderer | null;

function request(name: string, error?: string): ProjectScriptEditorRequest {
  return {
    scriptId: name,
    initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name, command: `run-${name}` },
    ...(error === undefined ? {} : { error }),
  };
}

function editor(nextRequest: ProjectScriptEditorRequest, scripts: ProjectScript[] = []) {
  return (
    <StrictMode>
      <ProjectScriptEditorDialog
        environmentId={EnvironmentId.make("test")}
        request={nextRequest}
        scripts={scripts}
        onSubmit={onSubmit}
        onClose={onClose}
        onDelete={onDelete}
      />
    </StrictMode>
  );
}

function open(nextRequest: ProjectScriptEditorRequest) {
  act(() => {
    if (renderer) renderer.update(editor(nextRequest));
    else renderer = create(editor(nextRequest));
  });
}

function submit(): Promise<void> {
  return renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} });
}

function saveButton() {
  return renderer!.root.findAllByType("button").find((button) => button.props.type === "submit")!;
}

function deferredSave() {
  let resolve!: (result: ProjectScriptActionResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ProjectScriptActionResult>((resolveResult, rejectResult) => {
    resolve = resolveResult;
    reject = rejectResult;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  renderer = null;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onSubmit.mockReset();
  onClose.mockReset();
  onDelete.mockReset();
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.unstubAllGlobals();
});

describe("project action editor save lifecycle", () => {
  it("keeps an invalid preview address for correction and accepts a bare host and port", async () => {
    onSubmit.mockResolvedValue(AsyncResult.success(undefined));
    open(request("build"));
    const editUrl = (value: string) =>
      act(() =>
        renderer!.root.findByProps({ id: "script-preview-url" }).props.onChange({
          target: { value },
        }),
      );
    editUrl("bad url");
    await act(submit);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(renderer!.root.findByProps({ id: "script-preview-url" }).props.value).toBe("bad url");

    editUrl("http://");
    await act(submit);
    expect(onSubmit).not.toHaveBeenCalled();

    editUrl("localhost:5173");
    await act(submit);
    expect(onSubmit.mock.lastCall?.[1].previewUrl).toBe("localhost:5173");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("blocks repeated submits and edits until the current save completes", async () => {
    const save = deferredSave();
    onSubmit.mockReturnValue(save.promise);
    open(request("build"));

    let completion!: Promise<void>;
    act(() => {
      completion = submit();
      void submit();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(saveButton().props.disabled).toBe(true);
    expect(renderer!.root.findByType("fieldset").props.disabled).toBe(true);
    const cancel = renderer!.root
      .findAllByType("button")
      .find((button) => button.children.includes("Cancel"))!;
    expect(cancel.props.disabled).not.toBe(true);

    await act(async () => {
      save.resolve(AsyncResult.success(undefined));
      await completion;
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close a replacement request or release its in-flight save", async () => {
    const first = deferredSave();
    const second = deferredSave();
    onSubmit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    open(request("build"));
    let firstCompletion!: Promise<void>;
    act(() => {
      firstCompletion = submit();
    });

    open(request("test"));
    expect(saveButton().props.disabled).toBe(false);
    expect(renderer!.root.findByProps({ id: "script-name" }).props.value).toBe("test");
    let secondCompletion!: Promise<void>;
    act(() => {
      secondCompletion = submit();
    });

    await act(async () => {
      first.resolve(AsyncResult.success(undefined));
      await firstCompletion;
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(saveButton().props.disabled).toBe(true);

    await act(async () => {
      second.resolve(AsyncResult.success(undefined));
      await secondCompletion;
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls.map(([scriptId]) => scriptId)).toEqual(["build", "test"]);
  });

  it.each(["failure", "rejection"] as const)(
    "ignores a stale %s after the request changes",
    async (outcome) => {
      const save = deferredSave();
      onSubmit.mockReturnValue(save.promise);
      open(request("build"));
      let completion!: Promise<void>;
      act(() => {
        completion = submit();
      });

      open(request("test", "New request error"));
      await act(async () => {
        if (outcome === "failure")
          save.resolve(AsyncResult.failure(Cause.fail(new Error("Old save error"))));
        else save.reject(new Error("Old save error"));
        await completion;
      });

      const messages = renderer!.root.findAllByType("p").flatMap((paragraph) => paragraph.children);
      expect(messages).toContain("New request error");
      expect(messages).not.toContain("Old save error");
      expect(saveButton().props.disabled).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it("shows a current save error and allows retry", async () => {
    onSubmit.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Save failed"))));
    onSubmit.mockResolvedValueOnce(AsyncResult.success(undefined));
    open(request("build"));

    await act(async () => {
      await submit();
    });
    expect(renderer!.root.findAllByType("p").flatMap((paragraph) => paragraph.children)).toContain(
      "Save failed",
    );
    expect(saveButton().props.disabled).toBe(false);
    expect(renderer!.root.findByType("fieldset").props.disabled).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      await submit();
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(["cancel", "unmount"] as const)("ignores save completion after %s", async (exit) => {
    const save = deferredSave();
    onSubmit.mockReturnValue(save.promise);
    open(request("build"));
    let completion!: Promise<void>;
    act(() => {
      completion = submit();
    });

    act(() => {
      if (exit === "cancel") {
        renderer!.root
          .findAllByType("button")
          .find((button) => button.children.includes("Cancel"))!
          .props.onClick();
      } else {
        renderer!.unmount();
        renderer = null;
      }
    });
    onClose.mockClear();
    await act(async () => {
      save.resolve(AsyncResult.success(undefined));
      await completion;
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

it("keeps hidden action names, command paths and preview URLs out of edits and saves the originals", async () => {
  const action = request("marble");
  action.initial.previewUrl = "http://marble.invalid";
  onSubmit.mockResolvedValue(AsyncResult.success(undefined));
  open(action);
  const field = (id: string) => renderer!.root.findByProps({ id: "script-" + id }).props;
  expect(field("preview-url").value).toBe(action.initial.previewUrl);
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
  );
  for (const id of ["name", "command", "preview-url"]) {
    expect(field(id).value).not.toContain("marble");
    expect(field(id).readOnly).toBe(true);
  }
  await act(submit);
  expect(onSubmit).toHaveBeenCalledWith(
    "marble",
    expect.objectContaining({
      name: "marble",
      command: "run-marble",
      previewUrl: "http://marble.invalid",
    }),
  );
});

it.each([false, true])(
  "keeps an unanswered Add from duplicating an action or replacing another edit (changed: %s)",
  async (changed) => {
    const adding = { ...request("build"), scriptId: null };
    const scripts: ProjectScript[] = [];
    onSubmit.mockImplementation(async (id, input) => {
      if (id === null) {
        scripts.push({
          id: scripts.length ? "build-2" : "build",
          name: input.name,
          command: input.command,
          icon: input.icon,
          runOnWorktreeCreate: false,
        });
        return AsyncResult.failure(Cause.interrupt());
      }
      return AsyncResult.success(undefined);
    });
    open(adding);
    await act(submit);
    expect(onClose).not.toHaveBeenCalled();
    expect(renderer!.root.findByProps({ id: "script-command" }).props.value).toBe("run-build");
    if (changed) scripts[0] = { ...scripts[0]!, command: "different" };
    await act(() => renderer!.update(editor(adding, scripts)));
    await act(submit);
    expect(scripts.map((script) => script.command)).toEqual([changed ? "different" : "run-build"]);
    expect(onSubmit.mock.calls.map(([id]) => id)).toEqual(changed ? [null] : [null, "build"]);
    expect(onClose).toHaveBeenCalledTimes(changed ? 0 : 1);
  },
);

it("tells the open action editor when its save was not confirmed", async () => {
  onSubmit.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  open(request("build"));
  await act(submit);
  expect(renderer!.root.findByProps({ role: "alert" }).children.join("")).toMatch(/check.*action/i);
  expect(onClose).not.toHaveBeenCalled();
});

it("can retry an edit after Add landed but the next save was refused", async () => {
  const adding = { ...request("test"), scriptId: null };
  const saved: ProjectScript = {
    id: "test",
    command: "run-test",
    name: "test",
    icon: "play",
    runOnWorktreeCreate: false,
  };
  onSubmit
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Busy"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  open(adding);
  await act(submit);
  await act(() => renderer!.update(editor(adding, [saved])));
  await act(() =>
    renderer!.root
      .findByProps({ id: "script-command" })
      .props.onChange({ target: { value: "run-test --all" } }),
  );
  await act(submit);
  expect(onClose).not.toHaveBeenCalled();
  await act(submit);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls.map(([id]) => id)).toEqual([null, "test", "test"]);
});
