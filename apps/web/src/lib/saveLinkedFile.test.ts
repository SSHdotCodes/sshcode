import {
  AssetFileSaveError,
  EnvironmentId,
  FILE_SAVE_FAILURE_MESSAGES,
  ThreadId,
} from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  createUrl: vi.fn((target: unknown) => target),
  executeAtomQuery: vi.fn(),
  environmentFetch: vi.fn<typeof fetch>(),
  downloadBlob: vi.fn(),
  connection: vi.fn(),
  add: vi.fn<(options: ToastOptions) => string>(() => "toast"),
  update: vi.fn<(id: string, options: ToastOptions) => void>(),
  close: vi.fn(),
}));
interface ToastOptions {
  readonly type?: string;
  readonly title?: string;
  readonly description?: string | undefined;
  readonly actionProps?: { readonly onClick: () => void } | undefined;
  readonly data?: { readonly whenNamesHidden?: { readonly title?: string } } | undefined;
}

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: mocks.executeAtomQuery,
  squashAtomCommandFailure: (result: { readonly cause: Cause.Cause<unknown> }) =>
    Cause.squash(result.cause),
}));
vi.mock("../components/ui/toast", () => ({
  toastManager: { add: mocks.add, update: mocks.update, close: mocks.close },
}));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
vi.mock("../state/assets", () => ({ assetEnvironment: { createUrl: mocks.createUrl } }));
vi.mock("../state/session", () => ({ readPreparedConnection: mocks.connection }));
vi.mock("./environmentDownload", () => ({ downloadBlob: mocks.downloadBlob }));
vi.mock("./environmentFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./environmentFetch")>()),
  environmentFetch: mocks.environmentFetch,
}));

const { saveLinkedFile } = await import("./saveLinkedFile");

const environmentId = EnvironmentId.make("tower");
const file = {
  environmentId,
  threadId: ThreadId.make("thread"),
  absolutePath: "/work/Q3: plan.xlsx",
};
const encrypted = pseudoOrigin(environmentId);

/** The place the person picked in the save dialog, holding `before` until the copy is whole. */
function pickedFile(before: number[] = []) {
  const state = { contents: before, written: [] as number[], removed: false, aborted: false };
  const picked = {
    name: "chosen.xlsx",
    createWritable: async () => ({
      write: async (bytes: Uint8Array) => void state.written.push(...bytes),
      close: async () => void (state.contents = state.written),
      abort: async () => void (state.aborted = true),
    }),
    getFile: async () => ({ size: state.contents.length }) as File,
    remove: async () => void (state.removed = true),
  };
  const dialog = vi.fn<(options: { suggestedName: string }) => Promise<typeof picked>>(
    async () => picked,
  );
  vi.stubGlobal("window", { showSaveFilePicker: dialog });
  return { state, dialog };
}
const said = () => {
  const last = mocks.update.mock.calls.at(-1)?.[1] ?? mocks.add.mock.calls.at(-1)?.[0];
  return { type: last?.type, title: last?.title, description: last?.description };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.connection.mockReturnValue({ httpBaseUrl: "http://127.0.0.1:3773" });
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

it("writes the file where the person chose, and says so", async () => {
  const { state, dialog } = pickedFile();
  await saveLinkedFile(file);
  expect(mocks.createUrl).toHaveBeenCalledWith({
    environmentId,
    input: {
      resource: { _tag: "media-file", threadId: "thread", path: file.absolutePath, save: true },
    },
  });
  expect(dialog).toHaveBeenCalledWith({ suggestedName: "Q3_ plan.xlsx" });
  expect(state).toEqual({
    contents: [1, 2, 3],
    written: [1, 2, 3],
    removed: false,
    aborted: false,
  });
  expect(said()).toEqual({ type: "success", title: "Saved chosen.xlsx", description: undefined });
  const alias = privacyLabel(true, "File", file.absolutePath, "Q3_ plan.xlsx");
  expect(mocks.add.mock.calls[0]?.[0].data?.whenNamesHidden?.title).toBe(`Saving ${alias}…`);
  expect(mocks.update.mock.calls.at(-1)?.[1].data?.whenNamesHidden?.title).toBe(`Saved ${alias}`);
});

it("says that a file is gone before it asks where to put it", async () => {
  const { dialog } = pickedFile();
  mocks.executeAtomQuery.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new AssetFileSaveError({ reason: "missing" }))),
  );
  await saveLinkedFile(file);
  expect(dialog).not.toHaveBeenCalled();
  expect(said()).toEqual({
    type: "error",
    title: "Could not save Q3_ plan.xlsx",
    description: FILE_SAVE_FAILURE_MESSAGES.missing,
  });
  expect(mocks.add.mock.calls.at(-1)?.[0].data?.whenNamesHidden?.title).toBe(
    `Could not save ${privacyLabel(true, "File", file.absolutePath, "Q3_ plan.xlsx")}`,
  );
});

it("says nothing when the dialog is closed", async () => {
  const { dialog } = pickedFile();
  dialog.mockRejectedValue(new DOMException("The user aborted a request.", "AbortError"));
  await saveLinkedFile(file);
  expect(mocks.add).not.toHaveBeenCalled();
  expect(mocks.environmentFetch).not.toHaveBeenCalled();
});

it("reports a read-only destination even when the picker calls it an abort", async () => {
  const { dialog } = pickedFile();
  dialog.mockRejectedValueOnce(
    new DOMException(
      "Failed to execute 'showSaveFilePicker' on 'Window': Failed to create or truncate file",
      "AbortError",
    ),
  );
  await saveLinkedFile(file);
  expect(said()).toEqual({
    type: "error",
    title: "Could not save Q3_ plan.xlsx",
    description: "Could not write to that location. Choose another folder or file name.",
  });
  expect(mocks.environmentFetch).not.toHaveBeenCalled();
  await saveLinkedFile(file);
  expect(said().type).toBe("success");
});

it("says in plain words that the dialog did not open", async () => {
  const { dialog } = pickedFile();
  dialog.mockRejectedValue(new DOMException("Must be handling a user gesture.", "SecurityError"));
  await saveLinkedFile(file);
  expect(said()).toMatchObject({
    type: "error",
    description: "The save dialog did not open. Press Save file again.",
  });
});

it("leaves no empty file after a failure, and an older file as it was", async () => {
  mocks.environmentFetch.mockImplementation(async () => new Response(null, { status: 409 }));
  const fresh = pickedFile();
  await saveLinkedFile(file);
  expect(fresh.state).toMatchObject({ aborted: true, removed: true });
  expect(said()).toEqual({
    type: "error",
    title: "Could not save Q3_ plan.xlsx",
    description: FILE_SAVE_FAILURE_MESSAGES.changed,
  });
  const older = pickedFile([9, 9]);
  await saveLinkedFile(file);
  expect(older.state).toMatchObject({ aborted: true, removed: false, contents: [9, 9] });
});

it("stops when the person says so", async () => {
  const { state } = pickedFile();
  let request: AbortSignal | null | undefined;
  mocks.environmentFetch.mockImplementation(async (_url, init) => {
    request = init?.signal;
    return new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])) }));
  });
  const done = saveLinkedFile(file);
  await expect.poll(() => state.written).toEqual([1]);
  mocks.add.mock.calls[0]?.[0].actionProps?.onClick();
  await done;
  expect(request?.aborted).toBe(true);
  expect(state).toMatchObject({ aborted: true, removed: true });
  expect(mocks.close).toHaveBeenCalledWith("toast");
  expect(mocks.update.mock.calls.every(([, options]) => options.type !== "error")).toBe(true);
});

it("gives up on a computer that does not answer, instead of a button that stays busy", async () => {
  vi.useFakeTimers();
  try {
    const { dialog } = pickedFile();
    mocks.executeAtomQuery.mockReturnValue(new Promise(() => undefined));
    const done = saveLinkedFile(file);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(dialog).not.toHaveBeenCalled();
    expect(said()).toMatchObject({ type: "error", title: "Could not save Q3_ plan.xlsx" });
  } finally {
    vi.useRealTimers();
  }
});

it("never fetches from another address than the file's own computer", async () => {
  const { dialog } = pickedFile();
  mocks.executeAtomQuery.mockResolvedValue(
    AsyncResult.success({
      relativeUrl: "https://elsewhere.test/api/assets/x/download",
      expiresAt: 0,
    }),
  );
  await saveLinkedFile(file);
  expect(dialog).not.toHaveBeenCalled();
  expect(mocks.environmentFetch).not.toHaveBeenCalled();
  expect(said()).toMatchObject({ type: "error" });
});

it("never navigates an iframe to the ticket URL; browsers without a save dialog fetch with auth and download a Blob", async () => {
  const createElement = vi.fn();
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { createElement });
  mocks.connection.mockReturnValue({
    httpBaseUrl: "http://127.0.0.1:3773",
    httpAuthorization: { _tag: "Bearer", token: "owner-bearer" },
  });
  await saveLinkedFile(file);
  expect(createElement).not.toHaveBeenCalled();
  expect(mocks.environmentFetch).toHaveBeenCalledTimes(1);
  const init = mocks.environmentFetch.mock.calls[0]?.[1];
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer owner-bearer");
  expect(mocks.downloadBlob).toHaveBeenCalledWith(expect.any(Blob), "Q3_ plan.xlsx");
  expect(said().title).toBe("Download started: Q3_ plan.xlsx");
  expect(mocks.update.mock.calls.at(-1)?.[1].data?.whenNamesHidden?.title).toBe("Download started");
});

it("sends cookies for same-origin plaintext saves and aborts on pagehide", async () => {
  const listeners = new Map<string, () => void>();
  const { state } = pickedFile();
  vi.stubGlobal("window", {
    showSaveFilePicker: (globalThis.window as { showSaveFilePicker?: unknown }).showSaveFilePicker,
    addEventListener: (event: string, fn: () => void) => void listeners.set(event, fn),
    removeEventListener: (event: string) => void listeners.delete(event),
  });
  let requestInit: RequestInit | undefined;
  mocks.environmentFetch.mockImplementation(async (_url, init) => {
    requestInit = init;
    return new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])) }));
  });
  const done = saveLinkedFile(file);
  await expect.poll(() => state.written).toEqual([1]);
  expect(requestInit?.credentials).toBe("include");
  listeners.get("pagehide")?.();
  await done;
  expect(requestInit?.signal?.aborted).toBe(true);
  expect(state).toMatchObject({ aborted: true, removed: true });
});

it("collects an encrypted file in such a browser, up to a size that fits in memory", async () => {
  vi.stubGlobal("window", {});
  mocks.connection.mockReturnValue({ httpBaseUrl: encrypted });
  await saveLinkedFile(file);
  expect(mocks.downloadBlob).toHaveBeenCalledWith(expect.any(Blob), "Q3_ plan.xlsx");
  mocks.downloadBlob.mockClear();
  const cancelled = vi.fn();
  mocks.environmentFetch.mockImplementation(
    async () =>
      new Response(new ReadableStream({ cancel: cancelled }), {
        headers: { "content-length": String(300 * 1024 * 1024) },
      }),
  );
  await saveLinkedFile(file);
  expect(mocks.downloadBlob).not.toHaveBeenCalled();
  expect(said().description).toContain("up to 256.0 MB");
});
