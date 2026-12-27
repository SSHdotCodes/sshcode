import { savedName, transferFile } from "@t3tools/client-runtime/file-save";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  DESKTOP_MEDIA_MAX_BYTES,
  type EnvironmentId,
} from "@t3tools/contracts";
import type { DragEvent, MouseEvent } from "react";
import type { ChatFileAttachment } from "../types";

import { toastManager } from "../components/ui/toast";
import { readEnvironmentScope, readPreparedConnection } from "../state/session";
import { canCopyFile } from "./copyFile";
import { environmentFetch } from "./environmentFetch";
import { fileDownloadFetch, signAsset, signFile, type LinkedFile } from "./saveLinkedFile";

type Source = LinkedFile | { environmentId: EnvironmentId; attachment: ChatFileAttachment };

// Electron needs a complete file when the drag gesture begins. Keep one preparation
// per window, independent of the clipboard, and skip links the pointer just passes.
interface Preparation {
  key: string;
  stop: AbortController;
  ready: Promise<void>;
  token?: string;
  attempted?: boolean;
  error?: string;
  until: number;
}

let current: Preparation | undefined;
let hover: ReturnType<typeof setTimeout> | undefined;

async function readFile(source: Source, signal: AbortSignal) {
  const chunks: Uint8Array[] = [];
  const linked = "absolutePath" in source;
  const length = await transferFile({
    signal,
    pausesMs: [],
    sign: () =>
      linked
        ? signFile(source)
        : signAsset(source.environmentId, {
            _tag: "attachment",
            attachmentId: source.attachment.id,
            fileName: source.attachment.name,
            mimeType: source.attachment.mimeType,
            disposition: "attachment",
          }),
    fetch: linked ? fileDownloadFetch(source.environmentId) : environmentFetch,
    onProgress: (received, total) => {
      if (Math.max(received, total ?? 0) > DESKTOP_MEDIA_MAX_BYTES)
        throw new Error("This file is too large to drag. Use Copy file instead.");
    },
    write: async (bytes) => {
      chunks.push(bytes);
    },
  });
  const data = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

export function fileDragProps(source: Source) {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const prepareDrag = bridge?.copyFile?.prepareDrag;
  const drag = bridge?.dragDesktopMedia;
  if (!prepareDrag || !drag || ("attachment" in source && source.attachment.downloadable === false))
    return;
  const { environmentId } = source;
  const linked = "absolutePath" in source;
  const name = linked ? savedName(source.absolutePath) : source.attachment.name;
  const key = JSON.stringify([
    environmentId,
    linked ? [source.threadId, source.absolutePath] : source.attachment.id,
    name,
  ]);
  const allowed = () =>
    canCopyFile(environmentId) &&
    readPreparedConnection(environmentId) &&
    readEnvironmentScope(
      environmentId,
      linked ? AuthFilesystemReadScope : AuthOrchestrationReadScope,
    );
  const prepare = () => {
    clearTimeout(hover);
    if (!allowed()) {
      current?.stop.abort();
      current = undefined;
      return;
    }
    if (current?.key === key && current.until > Date.now()) return current;
    current?.stop.abort();
    const stop = new AbortController();
    const item: Preparation = {
      key,
      stop,
      until: Date.now() + 30_000,
      ready: readFile(source, stop.signal)
        .then(async (bytes) => {
          if (stop.signal.aborted || !allowed()) return;
          item.token = await prepareDrag(name, bytes);
        })
        .catch((error: unknown) => {
          item.error = error instanceof Error ? error.message : "Use Copy file instead.";
        }),
    };
    current = item;
    return item;
  };
  return {
    draggable: true,
    onMouseEnter: (event: MouseEvent) => {
      clearTimeout(hover);
      const element = event.currentTarget;
      hover = setTimeout(() => {
        if (element.isConnected) prepare();
      }, 250);
    },
    onMouseDown: (event: MouseEvent) => (event.button === 0 ? prepare()?.ready : undefined),
    onMouseLeave: () => {
      clearTimeout(hover);
      if (current?.key === key && !current.attempted) {
        current.stop.abort();
        current = undefined;
      }
    },
    onDragStart: (event: DragEvent) => {
      event.preventDefault();
      const item = prepare();
      if (!item) return;
      if (item.token) {
        current = undefined;
        return drag(item.token);
      }
      if (item.attempted) return;
      item.attempted = true;
      void item.ready.then(() => {
        if (item !== current || item.stop.signal.aborted || !allowed()) return;
        if (!item.token) current = undefined;
        toastManager.add(
          item.token
            ? { type: "info", title: "File ready. Drag it again." }
            : { type: "error", title: "Could not drag the file", description: item.error },
        );
      });
    },
  };
}
