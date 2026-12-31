import { AssetFileSaveError, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { DragEvent, MouseEvent } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  makeWorkspaceFileDropHandlers,
  rememberTreeDrag,
} from "../components/chat/workspaceFileDrop";

interface ToastOptions {
  readonly type?: string;
  readonly title?: string;
  readonly description?: string | undefined;
  readonly data?: { readonly whenNamesHidden?: { readonly title?: string } } | undefined;
}
const mocks = vi.hoisted(() => ({
  createUrl: vi.fn((target: unknown) => target),
  executeAtomQuery: vi.fn(),
  environmentFetch: vi.fn<typeof fetch>(),
  config: { saveFiles: true as boolean | undefined },
  preparedTarget: null as ((environmentId: string) => { readonly _tag: string }) | null,
  add: vi.fn<(options: ToastOptions) => string>(() => "toast"),
  update: vi.fn<(id: string, options: ToastOptions) => void>(),
  close: vi.fn(),
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: mocks.executeAtomQuery,
  squashAtomCommandFailure: (result: { readonly cause: Cause.Cause<unknown> }) =>
    Cause.squash(result.cause),
}));
vi.mock("../components/ui/toast", () => ({
  toastManager: { add: mocks.add, update: mocks.update, close: mocks.close },
}));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => mocks.config } }));
vi.mock("../state/server", () => ({ serverEnvironment: { configValueAtom: () => ({}) } }));
vi.mock("../state/assets", () => ({ assetEnvironment: { createUrl: mocks.createUrl } }));
vi.mock("../state/session", () => ({
  readEnvironmentScope: () => true,
  readPreparedConnection: (environmentId: string) => ({
    httpBaseUrl: "http://127.0.0.1:3773",
    target: mocks.preparedTarget
      ? mocks.preparedTarget(environmentId)
      : {
          _tag: environmentId === "this-mac" ? "PrimaryConnectionTarget" : "RelayConnectionTarget",
        },
  }),
}));
vi.mock("./environmentFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./environmentFetch")>()),
  environmentFetch: mocks.environmentFetch,
}));

const { canCopyFile, copyAsset, copyKeptFile, copyLinkedFile } = await import("./copyFile");
const { fileDragProps } = await import("./fileDrag");

const here = EnvironmentId.make("this-mac");
const elsewhere = EnvironmentId.make("tower");
const file = {
  environmentId: elsewhere,
  threadId: ThreadId.make("thread"),
  absolutePath: "/work/plan.xlsx",
};

/** The Mac app's side, with a list for the clipboard. */
function macApp(options?: { readonly localEnvironmentEnabled?: boolean }) {
  const clipboard: Array<{ readonly name: string; readonly bytes?: number[] }> = [];
  const bridge = {
    prepareDrag: vi.fn(async () => "prepared"),
    written: [] as number[],
    replaced: false,
    original: vi.fn(async (path: string) => {
      clipboard.push({ name: path });
      return true;
    }),
    start: vi.fn(async () => "token"),
    write: vi.fn(async (_token: string, bytes: Uint8Array) => {
      if (!bridge.replaced) bridge.written.push(...bytes);
      return !bridge.replaced;
    }),
    finish: vi.fn(async (_token: string, name: string) => {
      if (!bridge.replaced) clipboard.push({ name, bytes: bridge.written });
      return !bridge.replaced;
    }),
    drop: vi.fn(async () => undefined),
  };
  const drag = vi.fn();
  vi.stubGlobal("window", {
    desktopBridge: {
      dragDesktopMedia: drag,
      getHostEnvironmentId: async () => here,
      ...(options?.localEnvironmentEnabled === undefined
        ? {}
        : { getLocalEnvironmentEnabled: () => options.localEnvironmentEnabled }),
      copyFile: bridge,
    },
  });
  return { bridge, clipboard, drag };
}
const said = () => {
  const last = mocks.update.mock.calls.at(-1)?.[1] ?? mocks.add.mock.calls.at(-1)?.[0];
  return { type: last?.type, title: last?.title, description: last?.description };
};
const copied = (name: string) => ({
  type: "success",
  title: `Copied ${name}`,
  description: "You can paste it into Finder or another app.",
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.config = { saveFiles: true };
  mocks.preparedTarget = null;
  mocks.executeAtomQuery.mockImplementation(async () =>
    AsyncResult.success({
      relativeUrl: "/api/assets/ticket/download",
      expiresAt: 0,
      fileRevision: "one",
    }),
  );
  mocks.environmentFetch.mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
});
afterEach(() => vi.unstubAllGlobals());

it("is offered in the Mac app to whoever may save files from that computer, and to nobody else", () => {
  vi.stubGlobal("window", {});
  expect(canCopyFile(elsewhere)).toBe(false);
  macApp();
  expect(canCopyFile(elsewhere)).toBe(true);
  expect(canCopyFile(undefined)).toBe(false);
  // A guest, a linked or a lesser device: the computer does not announce it to them.
  mocks.config = { saveFiles: undefined };
  expect(canCopyFile(elsewhere)).toBe(false);
});

it("drags the saved attachment without replacing the clipboard or giving out a path", async () => {
  const { bridge, clipboard, drag } = macApp();
  const attachment = {
    type: "file",
    id: "notes",
    mimeType: "text/plain",
    name: "notes.txt",
    sizeBytes: 3,
  } as const;
  const source = { environmentId: elsewhere, attachment };
  const target = fileDragProps(source)!;
  await target.onMouseDown({ button: 0 } as MouseEvent);
  expect(mocks.createUrl).toHaveBeenCalledWith({
    environmentId: elsewhere,
    input: {
      resource: {
        _tag: "attachment",
        attachmentId: "notes",
        fileName: "notes.txt",
        mimeType: "text/plain",
        disposition: "attachment",
      },
    },
  });
  expect(bridge.prepareDrag).toHaveBeenCalledWith("notes.txt", new Uint8Array([1, 2, 3]));
  target.onDragStart({ preventDefault: vi.fn() } as unknown as DragEvent);
  expect(drag).toHaveBeenCalledExactlyOnceWith("prepared");
  expect(clipboard).toEqual([]);
  expect(
    fileDragProps({ ...source, attachment: { ...attachment, downloadable: false } }),
  ).toBeUndefined();
});

it("does not prepare a drag without save access or hand out an oversized file", async () => {
  const { bridge, drag } = macApp();
  const target = fileDragProps(file)!;
  const down = () => target.onMouseDown({ button: 0 } as MouseEvent);
  mocks.config = { saveFiles: undefined };
  await down();
  expect(mocks.createUrl).not.toHaveBeenCalled();
  mocks.config = { saveFiles: true };
  mocks.environmentFetch.mockResolvedValueOnce(
    new Response(null, { headers: { "content-length": "500000000" } }),
  );
  await down();
  target.onDragStart({ preventDefault: vi.fn() } as unknown as DragEvent);
  await Promise.resolve();
  expect(bridge.prepareDrag).not.toHaveBeenCalled();
  expect(drag).not.toHaveBeenCalled();
  expect(said().description).toContain("Use Copy file");
});

it("puts a file of this Mac on the clipboard as it is, after its server agreed", async () => {
  const { bridge, clipboard } = macApp();
  await copyLinkedFile({ ...file, environmentId: here });
  expect(mocks.createUrl).toHaveBeenCalledWith({
    environmentId: here,
    input: {
      resource: { _tag: "media-file", threadId: "thread", path: file.absolutePath, save: true },
    },
  });
  expect(clipboard).toEqual([{ name: file.absolutePath }]);
  expect(bridge.start).not.toHaveBeenCalled();
  expect(mocks.environmentFetch).not.toHaveBeenCalled();
  expect(said()).toEqual(copied("plan.xlsx"));
  const notice = mocks.add.mock.calls.at(-1)?.[0];
  expect(notice?.data?.whenNamesHidden?.title).toBe(
    `Copied ${privacyLabel(true, "File", file.absolutePath, "plan.xlsx")}`,
  );
});

it("never calls bridge.original for a remote, paired, or SSH connection claiming this Mac's hostEnvironmentId", async () => {
  for (const tag of [
    "RelayConnectionTarget",
    "BearerConnectionTarget",
    "SshConnectionTarget",
  ] as const) {
    vi.clearAllMocks();
    mocks.preparedTarget = () => ({ _tag: tag });
    const { bridge, clipboard } = macApp();
    await copyLinkedFile({ ...file, environmentId: here });
    expect(bridge.original).not.toHaveBeenCalled();
    expect(bridge.start).toHaveBeenCalledTimes(1);
    expect(mocks.environmentFetch).toHaveBeenCalledTimes(1);
    expect(clipboard).toEqual([{ name: "plan.xlsx", bytes: [1, 2, 3] }]);
  }
});

it("never calls bridge.original when this Mac's local server is turned off", async () => {
  mocks.preparedTarget = () => ({ _tag: "PrimaryConnectionTarget" });
  const { bridge, clipboard } = macApp({ localEnvironmentEnabled: false });
  await copyLinkedFile({ ...file, environmentId: here });
  expect(bridge.original).not.toHaveBeenCalled();
  expect(bridge.start).toHaveBeenCalledTimes(1);
  expect(clipboard).toEqual([{ name: "plan.xlsx", bytes: [1, 2, 3] }]);
});

it("copies nothing the server refuses", async () => {
  const { clipboard } = macApp();
  mocks.executeAtomQuery.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new AssetFileSaveError({ reason: "not_owner" }))),
  );
  for (const environmentId of [here, elsewhere]) {
    await copyLinkedFile({ ...file, environmentId });
    expect(clipboard).toEqual([]);
    expect(said()).toEqual({
      type: "error",
      title: "Could not copy plan.xlsx",
      description: "Only the owner of this computer can copy files from it.",
    });
  }
});

it("fetches a file of another computer first, and says so meanwhile", async () => {
  const { bridge, clipboard } = macApp();
  await copyLinkedFile(file);
  expect(bridge.original).not.toHaveBeenCalled();
  expect(mocks.add.mock.calls[0]?.[0]).toMatchObject({
    type: "loading",
    title: "Copying plan.xlsx…",
  });
  expect(clipboard).toEqual([{ name: "plan.xlsx", bytes: [1, 2, 3] }]);
  expect(said()).toEqual(copied("plan.xlsx"));
  const alias = privacyLabel(true, "File", file.absolutePath, "plan.xlsx");
  expect(mocks.add.mock.calls.at(-1)?.[0]?.data?.whenNamesHidden?.title).toBe(`Copying ${alias}…`);
  expect(mocks.update.mock.calls.at(-1)?.[1]?.data?.whenNamesHidden?.title).toBe(`Copied ${alias}`);
});

it("ends without a word when a newer copy took its place", async () => {
  const { bridge, clipboard } = macApp();
  bridge.replaced = true;
  await copyLinkedFile(file);
  await copyKeptFile("chart.png", async () => new Response("chart"));
  expect(clipboard).toEqual([]);
  expect(mocks.close).toHaveBeenCalledTimes(2);
  expect(mocks.update.mock.calls.filter(([, options]) => options.type !== undefined)).toEqual([]);
});

it("keeps the last file copied when the first picture arrives late", async () => {
  const { bridge, clipboard } = macApp();
  let latest = 0;
  bridge.start.mockImplementation(async () => String(++latest));
  bridge.write.mockImplementation(async (token, data) => {
    if (token !== String(latest)) return false;
    bridge.written.push(...data);
    return true;
  });
  await copyKeptFile("first.png", async () => {
    await copyLinkedFile(file);
    return new Response("late");
  });
  expect(clipboard).toEqual([{ name: "plan.xlsx", bytes: [1, 2, 3] }]);
});

it("stops downloading a large attachment as soon as the Mac reports a newer copy", async () => {
  const { bridge, clipboard } = macApp();
  bridge.replaced = true;
  const cancel = vi.fn();
  let reads = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (reads++ === 0) controller.enqueue(new Uint8Array(1024 * 1024));
        else controller.close();
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  mocks.environmentFetch.mockResolvedValueOnce(
    new Response(body, {
      headers: { "content-length": String(2 ** 31), "content-type": "video/mp4" },
    }),
  );
  await copyAsset(elsewhere, "clip.mp4", { _tag: "attachment", attachmentId: "clip" });
  expect(bridge.write).toHaveBeenCalledOnce();
  expect(reads).toBe(1);
  expect(cancel).toHaveBeenCalledOnce();
  expect(clipboard).toEqual([]);
});

it("discards the pending copy when the picture cannot be fetched", async () => {
  const { bridge, clipboard } = macApp();
  await copyKeptFile("missing.png", async () => {
    throw new Error("Missing picture");
  });
  expect(bridge.drop).toHaveBeenCalledWith("token");
  expect(clipboard).toEqual([]);
  expect(said()).toMatchObject({ type: "error", description: "Missing picture" });
});

it("discards a partial file when the download breaks after the first write", async () => {
  const { bridge, clipboard } = macApp();
  bridge.write.mockResolvedValue(true);
  let first = true;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!first) return controller.error(new Error("Download interrupted"));
      controller.enqueue(new Uint8Array(1024 * 1024));
      first = false;
    },
  });
  await copyKeptFile("clip.mp4", async () => new Response(body));
  expect(bridge.write).toHaveBeenCalledOnce();
  expect(bridge.drop).toHaveBeenCalledWith("token");
  expect(clipboard).toEqual([]);
  expect(said()).toMatchObject({ type: "error", description: "Download interrupted" });
});

it("says when this Mac has no room, and leaves nothing behind", async () => {
  const { bridge } = macApp();
  bridge.write.mockRejectedValue(new Error("ENOSPC: no space left on device, write"));
  for (const copy of [
    () => copyLinkedFile(file),
    () => copyKeptFile("chart.png", async () => new Response("chart")),
  ]) {
    await copy();
    expect(said()).toMatchObject({
      type: "error",
      description: "There is not enough room on this device for the file.",
    });
  }
  expect(bridge.drop).toHaveBeenCalledTimes(2);
});

it("gives a picture that is only named in words the ending its kind has", async () => {
  const { clipboard } = macApp();
  const picture = async () => new Response(new Blob([new Uint8Array([7])], { type: "image/png" }));
  for (const name of ["Sales in Q3", "chart.png", "Photo.JPG", "Build 1.2"])
    await copyKeptFile(name, picture);
  expect(clipboard.map((entry) => entry.name)).toEqual([
    "Sales in Q3.png",
    "chart.png",
    "Photo.JPG",
    "Build 1.2.png",
  ]);
});

it("hands this Mac a server ticket for a local drag, never a path or the clipboard", async () => {
  const { bridge, drag, clipboard } = macApp();
  const prepareOriginalDrag = vi.fn(async () => ({
    token: "original",
    path: "/canonical/plan.xlsx",
  }));
  Object.assign(bridge, { prepareOriginalDrag });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      desktopBridge: { ...window.desktopBridge, getPathForFile: () => "/canonical/plan.xlsx" },
    }),
  );
  const insert = vi.fn();
  const source = fileDragProps(
    { ...file, environmentId: here },
    {
      started: (token, path) => rememberTreeDrag(path, token, insert),
      released: () => false,
    },
  )!;
  await source.onDragStart({ preventDefault: vi.fn() });
  // A symlink in the project path resolves to a different directory on the Mac.
  const addFiles = vi.fn();
  makeWorkspaceFileDropHandlers({ addFiles, addFolders: vi.fn(), setDragActive: vi.fn() }).onDrop({
    dataTransfer: { types: ["Files"], files: [new File([], "plan.xlsx")], dropEffect: "copy" },
    relatedTarget: null,
    currentTarget: { contains: () => false },
    preventDefault: vi.fn(),
  });
  expect(insert).toHaveBeenCalledOnce();
  expect(addFiles).not.toHaveBeenCalled();
  expect(prepareOriginalDrag).toHaveBeenCalledExactlyOnceWith("ticket");
  expect(mocks.environmentFetch).not.toHaveBeenCalled();
  expect(drag).toHaveBeenCalledExactlyOnceWith("original");
  expect(clipboard).toEqual([]);
});

it("a remote connection with the host id still drags a copy, even on the first fast gesture", async () => {
  const { bridge, drag } = macApp();
  const prepareOriginalDrag = vi.fn(async () => ({
    token: "original",
    path: "/canonical/plan.xlsx",
  }));
  Object.assign(bridge, { prepareOriginalDrag });
  mocks.preparedTarget = () => ({ _tag: "SshConnectionTarget" });
  const source = fileDragProps({ ...file, environmentId: here })!;
  await source.onDragStart({ preventDefault: vi.fn() });
  expect(prepareOriginalDrag).not.toHaveBeenCalled();
  expect(bridge.prepareDrag).toHaveBeenCalledWith("plan.xlsx", new Uint8Array([1, 2, 3]));
  expect(drag).toHaveBeenCalledExactlyOnceWith("prepared");
});

it("releasing before the remote file arrives cancels it with a Copy file hint", async () => {
  const { bridge, drag } = macApp();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { desktopBridge: window.desktopBridge }),
  );
  let finish!: (response: Response) => void;
  let begin!: () => void;
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  mocks.environmentFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
        begin();
      }),
  );
  const source = fileDragProps(file)!;
  const result = source.onDragStart({ preventDefault: vi.fn() });
  await started;
  window.dispatchEvent(new Event("mouseup"));
  finish(new Response("late"));
  await result;
  expect(said().description).toContain("Copy file");
  expect(bridge.prepareDrag).not.toHaveBeenCalled();
  expect(drag).not.toHaveBeenCalled();
});
