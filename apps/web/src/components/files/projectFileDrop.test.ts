import {
  AuthFilesystemWriteScope,
  EnvironmentId,
  type ProjectSaveFileInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, afterEach, expect, it, vi } from "vite-plus/test";

const mock = vi.hoisted(() => ({
  config: {
    projectFileUploads: true,
    environment: {
      capabilities: { attachmentUploads: true, fileAttachments: { maxUploadBytes: 100 } },
    },
  },
  scope: vi.fn((_scope: string) => true),
  write: vi.fn(),
  transfer: vi.fn(),
  remove: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  close: vi.fn(),
}));
vi.mock("~/components/ui/toast", () => ({
  stackedThreadToast: (x: unknown) => x,
  toastManager: mock,
}));
vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: { get: (x: unknown) => x } }));
vi.mock("~/state/attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("~/state/projects", () => ({
  projectEnvironment: { writeFile: { permissionAtom: () => true } },
}));
vi.mock("~/state/server", () => ({ serverEnvironment: { configValueAtom: () => mock.config } }));
vi.mock("~/state/session", () => ({
  readEnvironmentScope: (_: unknown, scope: string) => mock.scope(scope),
  readPreparedConnection: () => ({ httpBaseUrl: "https://computer.invalid" }),
}));
vi.mock("~/lib/attachmentUploadQueue", () => ({ uploadBytes: mock.transfer }));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: async (_: unknown, _command: unknown, target: unknown) => mock.write(target),
}));
vi.mock("@t3tools/client-runtime/state/attachments", () => ({
  streamedFileUploadBytes: (n: number) => n,
  formatAttachmentSize: (size: number) => size + " B",
  deletePendingAttachmentUpload: mock.remove,
  runAttachmentUploadCycle: async (args: {
    onMinted: (id: string) => string;
    resolveUploadUrl: (relative: string) => string;
    transport: (url: string) => { done: Promise<void>; abort: () => void };
    onTransferStart: (fn: () => void) => void;
  }) => {
    args.onMinted("pending-file");
    const job = args.transport(args.resolveUploadUrl("/api/attachments/upload/test"));
    args.onTransferStart(job.abort);
    await job.done;
    return { status: "uploaded", attachmentId: "pending-file" };
  },
}));
import { copyFilesIntoProject, projectUploadLimit } from "./projectFileDrop";

const destination = {
  environmentId: EnvironmentId.make("computer"),
  cwd: "/work",
  folder: "docs/",
};
const file = new File(["data"], "notes.txt");
const conflict = (revision: string) => ({ _tag: "Success", value: { conflict: { revision } } });
beforeEach(() => {
  vi.clearAllMocks();
  mock.add.mockReset();
  mock.write.mockReset();
  vi.stubGlobal("window", { desktopBridge: { getClientPlatform: () => "darwin" } });
  mock.config.projectFileUploads = true;
  mock.config.environment.capabilities.fileAttachments.maxUploadBytes = 100;
  mock.scope.mockReturnValue(true);
  mock.transfer.mockReturnValue({ done: Promise.resolve(), abort: vi.fn() });
  mock.write.mockImplementation(({ input }: { input: ProjectSaveFileInput }) => ({
    _tag: "Success",
    value: { relativePath: input.relativePath },
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("keeps the destination through Keep both and retries a name claimed in the meantime without uploading again", async () => {
  mock.write.mockReturnValueOnce(conflict("original")).mockReturnValueOnce(conflict("taken"));
  mock.add.mockImplementation((t) => {
    if (t.type === "warning") queueMicrotask(() => t.actionProps.onClick());
  });
  expect(await copyFilesIntoProject(destination, [file])).toEqual(["docs/notes 3.txt"]);
  expect(mock.transfer).toHaveBeenCalledOnce();
  expect(mock.transfer).toHaveBeenCalledWith(
    expect.objectContaining({ file, url: "https://computer.invalid/api/attachments/upload/test" }),
  );
  for (const [index, relativePath] of [
    "docs/notes.txt",
    "docs/notes 2.txt",
    "docs/notes 3.txt",
  ].entries()) {
    expect(mock.write).toHaveBeenNthCalledWith(index + 1, {
      environmentId: "computer",
      input: { cwd: "/work", relativePath, upload: { attachmentId: "pending-file", sizeBytes: 4 } },
    });
  }
  expect(mock.remove).toHaveBeenCalledOnce();
});
it("carries a script's execute bits through Keep both", async () => {
  const script = new File(["#!/bin/sh\n"], "run");
  const getFileExecuteBits = vi.fn(async () => 0o100);
  vi.stubGlobal("window", {
    desktopBridge: { getClientPlatform: () => "darwin", getFileExecuteBits },
  });
  mock.write.mockReturnValueOnce(conflict("original"));
  mock.add.mockImplementation((t) => {
    if (t.type === "warning") queueMicrotask(() => t.actionProps.onClick());
  });
  expect(await copyFilesIntoProject(destination, [script])).toEqual(["docs/run 2"]);
  expect(getFileExecuteBits).toHaveBeenCalledWith(script);
  expect(mock.write.mock.calls[1]![0].input.executeBits).toBe(0o100);
});

it("Replace applies only to the version shown, then a second change can be skipped", async () => {
  mock.write.mockReturnValueOnce(conflict("original")).mockReturnValueOnce(conflict("changed"));
  mock.add.mockImplementation((t) => {
    if (t.type === "warning")
      queueMicrotask(() =>
        t.title === "That name is taken"
          ? t.data.additionalActions[0].props.onClick()
          : t.data.secondaryActionProps.onClick(),
      );
  });
  expect(await copyFilesIntoProject(destination, [file])).toEqual([]);
  expect(mock.write).toHaveBeenCalledTimes(2);
  expect(mock.write.mock.calls[1]![0].input.ifRevision).toBe("original");
  expect(mock.remove).toHaveBeenCalledOnce();
});
it("does not accept a guest, a read-only window, an oversized file or revoked access after upload", async () => {
  mock.config.projectFileUploads = false;
  expect(projectUploadLimit(destination.environmentId)).toBe(0);
  mock.config.projectFileUploads = true;
  mock.scope.mockImplementation((scope) => scope !== AuthFilesystemWriteScope);
  expect(projectUploadLimit(destination.environmentId)).toBe(0);
  mock.scope.mockReturnValue(true);
  expect(
    await copyFilesIntoProject(destination, [new File([new Uint8Array(101)], "huge")]),
  ).toEqual([]);
  expect(mock.transfer).not.toHaveBeenCalled();
  mock.transfer.mockImplementationOnce(() => {
    mock.scope.mockReturnValue(false);
    return { done: Promise.resolve(), abort: vi.fn() };
  });
  expect(await copyFilesIntoProject(destination, [file])).toEqual([]);
  expect(mock.write).not.toHaveBeenCalled();
  expect(mock.remove).toHaveBeenCalledOnce();
});
it("checks the exact destination after losing the save reply and keeps the upload until then", async () => {
  mock.write
    .mockReturnValueOnce(AsyncResult.fail({ _tag: "RpcClientError" }))
    .mockImplementationOnce(({ input }) => {
      expect(mock.remove).not.toHaveBeenCalled();
      expect(input).toMatchObject({
        relativePath: "docs/notes.txt",
        checkOnly: true,
        resendAfterSocketLoss: true,
        upload: { attachmentId: "pending-file" },
      });
      return { _tag: "Success", value: { relativePath: input.relativePath } };
    });
  expect(await copyFilesIntoProject(destination, [file])).toEqual(["docs/notes.txt"]);
  expect(mock.transfer).toHaveBeenCalledOnce();
  expect(mock.remove).toHaveBeenCalledOnce();
  expect(mock.add).toHaveBeenLastCalledWith(expect.objectContaining({ type: "success" }));
});
it("does not claim a failure if the computer still cannot confirm the copy", async () => {
  mock.write
    .mockReturnValueOnce(AsyncResult.fail({ _tag: "RpcClientError" }))
    .mockReturnValueOnce(AsyncResult.fail({ _tag: "EnvironmentRpcUnavailableError" }));
  expect(await copyFilesIntoProject(destination, [file])).toEqual([]);
  expect(mock.add).toHaveBeenLastCalledWith(expect.objectContaining({ type: "warning" }));
  expect(mock.remove).toHaveBeenCalledOnce();
});

it("Stop cancels the transfer, discards the pending upload and skips later files", async () => {
  mock.config.environment.capabilities.fileAttachments.maxUploadBytes = 2 * 1024 * 1024;
  mock.add.mockReturnValue("progress");
  const huge = new File([new Uint8Array(1024 * 1024)], "big.bin");
  const abort = vi.fn();
  mock.transfer.mockImplementationOnce(() => {
    queueMicrotask(() => mock.add.mock.calls[0]![0].actionProps.onClick());
    return { done: Promise.resolve(), abort };
  });
  expect(await copyFilesIntoProject(destination, [huge, file])).toEqual([]);
  expect(abort).toHaveBeenCalledOnce();
  expect(mock.transfer).toHaveBeenCalledOnce();
  expect(mock.write).not.toHaveBeenCalled();
  expect(mock.remove).toHaveBeenCalledOnce();
});
it("an empty file at the root needs no attachment", async () => {
  expect(
    await copyFilesIntoProject({ ...destination, folder: "" }, [new File([], ".ignore")]),
  ).toEqual([".ignore"]);
  expect(mock.transfer).not.toHaveBeenCalled();
  expect(mock.write.mock.calls[0]![0].input).toEqual({
    cwd: "/work",
    relativePath: ".ignore",
    upload: null,
  });
});

it.each([
  ["interrupted", Cause.interrupt()],
  ["unreadable", Cause.fail({ _tag: "SchemaError" })],
] as const)(
  "checks the copy on disk after an %s reply instead of reporting a failure",
  async (_, cause) => {
    const stored = new Set<string>();
    mock.write.mockImplementation(({ input }) => {
      if (!input.checkOnly) {
        stored.add(input.relativePath);
        return AsyncResult.failure(cause);
      }
      expect(mock.remove).not.toHaveBeenCalled();
      return AsyncResult.success({
        relativePath: input.relativePath,
        ...(!stored.has(input.relativePath) ? { conflict: {} } : {}),
      });
    });
    expect(await copyFilesIntoProject(destination, [file])).toEqual([...stored]);
    expect(mock.write).toHaveBeenCalledTimes(2);
    expect(mock.add).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Copied docs/notes.txt" }),
    );
    expect(mock.remove).toHaveBeenCalledOnce();
  },
);

it("ends a partial drop with the number confirmed out of all files", async () => {
  mock.write.mockReturnValueOnce(AsyncResult.fail(new Error("Disk full")));
  const saved = await copyFilesIntoProject(destination, [
    file,
    new File([], "one"),
    new File([], "two"),
  ]);
  expect(saved).toEqual(["docs/one", "docs/two"]);
  expect(mock.add).toHaveBeenCalledWith(expect.objectContaining({ description: "Disk full" }));
  expect(mock.add).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "warning", title: "Confirmed 2 of 3 copies" }),
  );
});

it.each(["Skip", "Stop"])(
  "does not count a file left out with %s as a missing copy",
  async (choice) => {
    const other = new File(["data"], "plan.txt");
    if (choice === "Skip") {
      mock.write.mockImplementation(({ input }: { input: ProjectSaveFileInput }) =>
        input.relativePath === "docs/plan.txt"
          ? conflict("theirs")
          : { _tag: "Success", value: { relativePath: input.relativePath } },
      );
      mock.add.mockImplementation((t) => {
        if (t.title === "That name is taken")
          queueMicrotask(() => t.data.secondaryActionProps.onClick());
      });
    } else {
      mock.config.environment.capabilities.fileAttachments.maxUploadBytes = 2 * 1024 * 1024;
      Object.defineProperty(other, "size", { value: 1024 * 1024 });
      mock.add.mockImplementation((t) => {
        if (t.title === "Copying plan.txt…") queueMicrotask(() => t.actionProps.onClick());
        return "progress";
      });
    }
    expect(await copyFilesIntoProject(destination, [file, other])).toEqual(["docs/notes.txt"]);
    expect(mock.add).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "success", title: "Copied docs/notes.txt" }),
    );
  },
);
