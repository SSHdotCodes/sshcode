import {
  authorizedFileFetch,
  FileSaveError,
  savedName,
  TRANSFER_WAITING,
  transferFile,
  transferLabel,
} from "@t3tools/client-runtime/file-save";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AssetResource, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import { readPreparedConnection } from "../state/session";
import { downloadBlob } from "./environmentDownload";
import { environmentFetch } from "./environmentFetch";

export interface LinkedFile {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly absolutePath: string;
}

/** Chromium's file on disk, written in place. TypeScript has no types for its save dialog. */
interface PickedFile {
  readonly name: string;
  createWritable(): Promise<{
    write(bytes: Uint8Array): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
  }>;
  getFile(): Promise<File>;
  remove?(): Promise<void>;
}
type SaveFilePicker = (options: { readonly suggestedName: string }) => Promise<PickedFile>;

/** A browser without a save dialog collects an encrypted file in memory first. */
const MAX_IN_MEMORY_BYTES = 256 * 1024 * 1024;
const PROGRESS_MS = 250;
/** A browser forgets the click a few seconds after it, and then opens no dialog. */
const ANSWER_MS = 10_000;

/** The answer, or a lost connection when none comes: a computer that is away gives none at all. */
export const answered = <A>(work: Promise<A>) =>
  new Promise<A>((resolve, reject) => {
    const timer = setTimeout(() => reject(new FileSaveError("connection")), ANSWER_MS);
    void work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

/** A new address for something on a computer, or its reason for not giving one. */
export async function signAsset(environmentId: EnvironmentId, resource: AssetResource) {
  const result = await executeAtomQuery(
    appAtomRegistry,
    assetEnvironment.createUrl({ environmentId, input: { resource } }),
    { refresh: true, reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const base = readPreparedConnection(environmentId)?.httpBaseUrl;
  if (!base) throw new FileSaveError("connection");
  const url = resolveAssetUrl(base, result.value.relativeUrl);
  // The file comes from its own computer, over the connection this app has to it.
  if (url === null || new URL(url).origin !== new URL(base).origin)
    throw new FileSaveError("unreadable");
  return { url, revision: result.value.fileRevision };
}

/** A new ticket for the file. Only its owner gets one. */
export const signFile = (file: LinkedFile) =>
  signAsset(file.environmentId, {
    _tag: "media-file",
    threadId: file.threadId,
    path: file.absolutePath,
    save: true,
  });

const pickerOf = (): SaveFilePicker | undefined =>
  typeof window !== "undefined" &&
  "showSaveFilePicker" in window &&
  typeof window.showSaveFilePicker === "function"
    ? (window.showSaveFilePicker.bind(window) as SaveFilePicker)
    : undefined;

/** Where the bytes go. `finish` makes the copy whole, `discard` leaves nothing behind. */
export interface Destination {
  readonly name: string;
  readonly maxBytes?: number;
  /** Aborts when nobody wants the copy any more. It then ends without a word. */
  readonly signal?: AbortSignal;
  readonly write: (bytes: Uint8Array) => Promise<void>;
  readonly finish: () => Promise<void>;
  readonly discard: () => Promise<void>;
}

/** Asks where to save. Null when the person closed the dialog. */
async function pickDestination(
  pick: SaveFilePicker,
  suggestedName: string,
): Promise<Destination | null> {
  let picked: PickedFile;
  try {
    picked = await pick({ suggestedName });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      // Chromium uses AbortError for both Cancel and a failed write after Save.
      if (error.message.includes("Failed to create or truncate file")) {
        throw new Error("Could not write to that location. Choose another folder or file name.", {
          cause: error,
        });
      }
      return null;
    }
    // A browser opens the dialog only right after a click, and only one at a time.
    throw new Error("The save dialog did not open. Press Save file again.", { cause: error });
  }
  const writable = await picked.createWritable();
  return {
    name: picked.name,
    write: (bytes) => writable.write(bytes),
    finish: () => writable.close(),
    discard: async () => {
      await writable.abort().catch(() => undefined);
      // The dialog left an empty file at the chosen place. One with contents is not ours to remove.
      const left = await picked.getFile().catch(() => null);
      if (left?.size === 0) await picked.remove?.().catch(() => undefined);
    },
  };
}

function memoryDestination(name: string): Destination {
  let pieces: Uint8Array<ArrayBuffer>[] = [];
  let buffered = 0;
  return {
    name,
    maxBytes: MAX_IN_MEMORY_BYTES,
    write: async (bytes) => {
      buffered += bytes.byteLength;
      if (buffered > MAX_IN_MEMORY_BYTES) {
        throw new Error(
          `This browser can only save files up to ${formatAttachmentSize(MAX_IN_MEMORY_BYTES)}. Use the SSHCode app for this one.`,
        );
      }
      pieces.push(new Uint8Array(bytes));
    },
    finish: async () => downloadBlob(new Blob(pieces), name),
    discard: async () => {
      pieces = [];
      buffered = 0;
    },
  };
}

/** What the person reads about a transfer. */
export interface TransferWords {
  readonly running: string;
  readonly done: string;
  readonly doneDetail?: string;
  readonly failed: string;
  readonly hidden?: {
    readonly running: string;
    readonly done: string;
    readonly failed: string;
  };
  readonly reason?: (error: unknown) => string;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : "Please try again.");

/** Says that it failed, in `toast` if that is still there. */
export function showTransferFailure(
  words: Pick<TransferWords, "failed" | "hidden" | "reason">,
  error: unknown,
  toast?: string,
) {
  const options = {
    type: "error",
    title: words.failed,
    description: (words.reason ?? reasonOf)(error),
    actionProps: undefined,
    ...(words.hidden ? { data: { whenNamesHidden: { title: words.hidden.failed } } } : {}),
  } as const;
  if (toast === undefined) toastManager.add(options);
  else toastManager.update(toast, options);
}

/**
 * Saves a copy of a file a chat links, from whichever computer it is on. Shows its own progress,
 * with a way to stop, and says why when it fails; it goes on when the panel closes.
 */
export async function saveLinkedFile(file: LinkedFile): Promise<void> {
  const suggestedName = savedName(file.absolutePath);
  const alias = privacyLabel(true, "File", file.absolutePath, suggestedName);
  const failed = `Could not save ${suggestedName}`;
  const pick = pickerOf();
  const hidden = {
    running: `Saving ${alias}…`,
    done: pick ? `Saved ${alias}` : "Download started",
    failed: `Could not save ${alias}`,
  };
  let destination: Destination | null;
  try {
    // Asked before the dialog: a file that can't be saved needs no place to go.
    await answered(signFile(file));
    destination = pick
      ? await pickDestination(pick, suggestedName)
      : memoryDestination(suggestedName);
  } catch (error) {
    return showTransferFailure({ failed, hidden }, error);
  }
  if (destination === null) return;
  const { name } = destination;
  await transferLinkedFile(file, destination, {
    running: `Saving ${name}…`,
    // A browser download has no receipt. Only a writable file confirms the save.
    done: pick ? `Saved ${name}` : `Download started: ${name}`,
    failed,
    hidden,
  });
}

export const fileDownloadFetch = (environmentId: EnvironmentId) =>
  authorizedFileFetch(environmentFetch, () => {
    const prepared = readPreparedConnection(environmentId);
    if (!prepared) return null;
    return {
      httpAuthorization: prepared.httpAuthorization ?? null,
      createDpopProof: async (input) => {
        const { runtime } = await import("./runtime");
        const signer = await runtime.runPromise(
          Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
        );
        if (signer._tag === "None") throw new FileSaveError("connection");
        return runtime.runPromise(signer.value.createProof(input));
      },
    };
  });

/** Brings the file to `destination`, with the progress and the outcome in one toast. */
export async function transferLinkedFile(
  file: LinkedFile,
  destination: Destination,
  words: TransferWords,
): Promise<void> {
  const { maxBytes } = destination;
  const stop = new AbortController();
  const unwanted = () => stop.abort();
  destination.signal?.addEventListener("abort", unwanted, { once: true });
  const onPageHide = () => stop.abort();
  window.addEventListener?.("pagehide", onPageHide, { once: true });
  let open = true;
  const toast = toastManager.add({
    type: "loading",
    title: words.running,
    actionProps: { children: "Stop", onClick: () => stop.abort() },
    data: words.hidden ? { whenNamesHidden: { title: words.hidden.running } } : undefined,
    onClose: () => {
      open = false;
    },
  });
  let shownAt = 0;
  try {
    await transferFile({
      sign: () => signFile(file),
      fetch: fileDownloadFetch(file.environmentId),
      write: destination.write,
      signal: stop.signal,
      onWaiting: () => {
        if (open) toastManager.update(toast, { description: TRANSFER_WAITING });
      },
      onProgress: (received, total) => {
        if (maxBytes !== undefined && Math.max(received, total ?? 0) > maxBytes)
          throw new Error(
            `This browser can only save files up to ${formatAttachmentSize(maxBytes)}. Use the SSHCode app for this one.`,
          );
        const now = performance.now();
        if (!open || now - shownAt < PROGRESS_MS) return;
        shownAt = now;
        toastManager.update(toast, {
          description: transferLabel(received, total, formatAttachmentSize),
        });
      },
    });
    await destination.finish();
    destination.signal?.throwIfAborted();
  } catch (error) {
    await destination.discard();
    if (stop.signal.aborted) return toastManager.close(toast);
    return showTransferFailure(words, error, open ? toast : undefined);
  } finally {
    window.removeEventListener?.("pagehide", onPageHide);
  }
  const saved = {
    type: "success",
    title: words.done,
    description: words.doneDetail,
    actionProps: undefined,
    ...(words.hidden ? { data: { whenNamesHidden: { title: words.hidden.done } } } : {}),
  } as const;
  if (open) toastManager.update(toast, saved);
  else toastManager.add(saved);
}
