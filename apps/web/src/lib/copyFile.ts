/**
 * "Copy file" in the Mac app's menus: the file itself on the clipboard, to paste into Finder or
 * another app. The same people may use it as "Save file": the owner of the computer the file is on.
 */
import { savedName, writeFailure } from "@t3tools/client-runtime/file-save";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import type { AssetResource, DesktopCopyFileBridge, EnvironmentId } from "@t3tools/contracts";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/filePreview";

import { toastManager } from "../components/ui/toast";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { readPreparedConnection } from "../state/session";
import { environmentFetch } from "./environmentFetch";
import {
  answered,
  type Destination,
  type LinkedFile,
  showTransferFailure,
  signAsset,
  signFile,
  transferLinkedFile,
  type TransferWords,
} from "./saveLinkedFile";

const PIECE_BYTES = 1024 * 1024;

const bridgeOf = (): DesktopCopyFileBridge | undefined =>
  typeof window === "undefined" ? undefined : window.desktopBridge?.copyFile;

/** Whether this window can put files on the clipboard at all. Only the Mac app can. */
export const copiesFiles = (): boolean => bridgeOf() !== undefined;

/** Whether a menu that opens now offers "Copy file" for something on this computer. */
export const canCopyFile = (environmentId: EnvironmentId | null | undefined): boolean =>
  environmentId != null &&
  copiesFiles() &&
  appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.saveFiles === true;

/** The reasons that a save words as saving. */
const COPY_REASONS: Readonly<Record<string, string>> = {
  changed: "The file changed while it was being copied. Try again.",
  not_a_file: "This is a folder or a special file, so it can't be copied.",
  not_owner: "Only the owner of this computer can copy files from it.",
};

const copyWords = (name: string, privacyKey = name): TransferWords => {
  const alias = privacyLabel(true, "File", privacyKey, name);
  return {
    running: `Copying ${name}…`,
    done: `Copied ${name}`,
    doneDetail: "You can paste it into Finder or another app.",
    failed: `Could not copy ${name}`,
    hidden: {
      running: `Copying ${alias}…`,
      done: `Copied ${alias}`,
      failed: `Could not copy ${alias}`,
    },
    reason: (error) =>
      (typeof error === "object" && error !== null && "reason" in error
        ? COPY_REASONS[String(error.reason)]
        : undefined) ?? (error instanceof Error ? error.message : "Please try again."),
  };
};

/** A new file on this Mac that takes the clipboard once it is whole. */
function clipboardDestination(
  bridge: DesktopCopyFileBridge,
  token: string,
  name: string,
): Destination {
  // A newer copy took its place, maybe one from another window.
  const replaced = new AbortController();
  let pieces: Uint8Array[] = [];
  let held = 0;
  const send = async () => {
    if (held === 0) return;
    const bytes = new Uint8Array(held);
    let at = 0;
    for (const piece of pieces) {
      bytes.set(piece, at);
      at += piece.byteLength;
    }
    pieces = [];
    held = 0;
    if (!(await bridge.write(token, bytes))) replaced.abort();
  };
  return {
    name,
    signal: replaced.signal,
    write: async (bytes) => {
      pieces.push(bytes);
      held += bytes.byteLength;
      if (held >= PIECE_BYTES) await send();
    },
    finish: async () => {
      try {
        await send();
        if (replaced.signal.aborted) return;
        if (!(await bridge.finish(token, name))) replaced.abort();
      } catch (cause) {
        throw writeFailure(cause);
      }
    },
    discard: () => bridge.drop(token).catch(() => undefined),
  };
}

/** A remote, paired or SSH server claiming this Mac's id must still transfer a copy. */
export async function isLocalFileSource(environmentId: EnvironmentId) {
  return (
    !isLocalEnvironmentDisabled() &&
    readPreparedConnection(environmentId)?.target._tag === "PrimaryConnectionTarget" &&
    (await window.desktopBridge?.getHostEnvironmentId?.()) === environmentId
  );
}

/**
 * Copies a file a chat or a panel names. One on this Mac goes to the clipboard as it is; one on
 * another computer is fetched first, with its progress and a way to stop.
 */
export async function copyLinkedFile(file: LinkedFile): Promise<void> {
  const bridge = bridgeOf();
  if (bridge === undefined) return;
  const name = savedName(file.absolutePath);
  const words = copyWords(name, file.absolutePath);
  let destination: Destination;
  try {
    if (await isLocalFileSource(file.environmentId)) {
      // Its server says whether the file is there and may be handed out.
      await answered(signFile(file));
      if (await bridge.original(file.absolutePath)) {
        toastManager.add({
          type: "success",
          title: words.done,
          description: words.doneDetail,
          ...(words.hidden ? { data: { whenNamesHidden: { title: words.hidden.done } } } : {}),
        });
        return;
      }
    }
    destination = clipboardDestination(bridge, await bridge.start(), name);
  } catch (error) {
    return showTransferFailure(words, error);
  }
  await transferLinkedFile(file, destination, words);
}

/** The usual ending for what a browser shows, for a picture that is only named in words. */
const ENDINGS: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
};

function withEnding(name: string, mimeType: string): string {
  const ending = ENDINGS[mimeType.split(";", 1)[0]!.trim().toLowerCase()];
  const own = /\.[^.\s]+$/.exec(name)?.[0].toLowerCase();
  return ending === undefined ||
    own === ending ||
    (own !== undefined && mediaMimeTypeFromExtension(own) !== null)
    ? name
    : name + ending;
}

/** Copies something a chat keeps itself, such as an attachment or a picture an agent made. */
export async function copyKeptFile(name: string, read: () => Promise<Response>): Promise<void> {
  const bridge = bridgeOf();
  if (bridge === undefined) return;
  const words = copyWords(name);
  let open = true;
  const toast = toastManager.add({
    type: "loading",
    title: words.running,
    data: words.hidden ? { whenNamesHidden: { title: words.hidden.running } } : undefined,
    onClose: () => {
      open = false;
    },
  });
  let token: string | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    // Reserve our turn before fetching. Otherwise a slow picture can replace a
    // newer copy, even one made in a different window.
    token = await bridge.start();
    const response = await read();
    const type = response.headers.get("content-type") ?? "";
    const destination = clipboardDestination(bridge, token, withEnding(name, type));
    reader = response.body?.getReader();
    while (reader && !destination.signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        reader.releaseLock();
        reader = undefined;
        break;
      }
      await destination.write(value).catch((cause: unknown) => {
        throw writeFailure(cause);
      });
    }
    if (!destination.signal?.aborted) await destination.finish();
    if (destination.signal?.aborted) return toastManager.close(toast);
  } catch (error) {
    if (token !== undefined) await bridge.drop(token).catch(() => undefined);
    return showTransferFailure(words, error, open ? toast : undefined);
  } finally {
    // A newer copy or a full disk can end this transfer before the download finishes.
    void reader?.cancel().catch(() => undefined);
  }
  const copied = {
    type: "success",
    title: words.done,
    description: words.doneDetail,
    ...(words.hidden ? { data: { whenNamesHidden: { title: words.hidden.done } } } : {}),
  } as const;
  if (open) toastManager.update(toast, copied);
  else toastManager.add(copied);
}

/** Copies what a chat keeps on its computer, such as an attachment, under the name it goes by. */
export const copyAsset = (environmentId: EnvironmentId, name: string, resource: AssetResource) =>
  copyKeptFile(name, async () => {
    const response = await environmentFetch((await signAsset(environmentId, resource)).url);
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error("The file could not be loaded. Try again.");
    }
    return response;
  });
