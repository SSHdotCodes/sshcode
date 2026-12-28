import { savedName, transferFile } from "@t3tools/client-runtime/file-save";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  DESKTOP_MEDIA_MAX_BYTES,
  type EnvironmentId,
} from "@t3tools/contracts";

import type { ChatFileAttachment } from "../types";

import { toastManager } from "../components/ui/toast";
import { readEnvironmentScope, readPreparedConnection } from "../state/session";
import { canCopyFile, isLocalFileSource } from "./copyFile";
import { environmentFetch } from "./environmentFetch";
import { fileDownloadFetch, signAsset, signFile, type LinkedFile } from "./saveLinkedFile";

type Source =
  | LinkedFile
  | {
      environmentId: EnvironmentId;
      attachment: Pick<
        ChatFileAttachment,
        "id" | "name" | "mimeType" | "sizeBytes" | "downloadable"
      >;
    };

interface TreeDrag {
  readonly started: (token: string, originalPath?: string) => void;
  readonly released: (event: MouseEvent) => boolean;
}

// One press per window. Releasing a click or starting another gesture cancels its fetch.
interface Preparation {
  key: string;
  stop: AbortController;
  ready: Promise<void>;
  prepared?: { token: string; path?: string };
  error?: string;
  dragging: boolean;
}

let current: Preparation | undefined;
const tooLarge = new Error("This file is too large to drag. Use Copy file instead.");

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
      if (Math.max(received, total ?? 0) > DESKTOP_MEDIA_MAX_BYTES) throw tooLarge;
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

export function fileDragProps(source: Source, tree?: TreeDrag) {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const prepareDrag = bridge?.copyFile?.prepareDrag;
  const original = bridge?.copyFile?.prepareOriginalDrag;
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
  if (tree && !allowed()) return;
  const prepare = () => {
    current?.stop.abort();
    current = undefined;
    if (!allowed()) return;
    const stop = new AbortController();
    const { signal } = stop;
    const token = async () => {
      if (linked && original && (await isLocalFileSource(environmentId))) {
        const { url } = await signFile(source);
        const ticket = /^\/api\/assets\/([^/]+)\/download$/.exec(new URL(url).pathname)?.[1];
        if (signal.aborted || !allowed()) return;
        const local = ticket ? await original(ticket) : null;
        if (local) return local;
        // A symbolic link with its own name needs a copy and a fresh ticket.
      }
      if (signal.aborted) return;
      const bytes = await readFile(source, signal);
      if (signal.aborted || !allowed()) return;
      return { token: await prepareDrag(name, bytes) };
    };
    const item: Preparation = {
      key,
      stop,
      dragging: false,
      ready: token().then(
        (value) => {
          if (value) item.prepared = value;
        },
        (error: unknown) => {
          if (error === tooLarge) item.error = tooLarge.message;
        },
      ),
    };
    current = item;
    const cancel = (event?: MouseEvent) => {
      if (signal.aborted) return;
      stop.abort();
      if (item.dragging && !(event && tree?.released(event)))
        toastManager.add({
          type: "info",
          title: "Drag stopped",
          description: item.error ?? "Use Copy file instead.",
        });
    };
    const opts = { capture: true, signal };
    window.addEventListener?.("mouseup", cancel, opts);
    window.addEventListener?.("blur", () => cancel(), opts);
    window.addEventListener?.("mousedown", () => stop.abort(), opts);
    window.addEventListener?.(
      "keydown",
      (event) => {
        if (event.key === "Escape") stop.abort();
      },
      opts,
    );
    const timer = setTimeout(() => cancel(), 5000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        if (current === item) current = undefined;
      },
      { once: true },
    );
    return item;
  };
  return {
    draggable: true,
    onMouseDown: (event: Pick<MouseEvent, "button">) => {
      if (event.button !== 0) return;
      // Older windows prepared linked files on press. On current Macs, wait for
      // an actual drag unless the attachment is known to be small.
      if (linked ? !!original : source.attachment.sizeBytes > 1024 * 1024) return;
      return prepare()?.ready;
    },
    onDragStart: (event: Pick<DragEvent, "preventDefault">) => {
      event.preventDefault();
      const item = current?.key === key ? current : prepare();
      if (!item || item.dragging) return;
      item.dragging = true;
      const start = () => {
        if (item !== current) return;
        // Even an oversized tree file can still land in the message box as a mention.
        if (tree && !item.prepared) return;
        item.stop.abort();
        if (!allowed()) return;
        if (item.prepared) {
          tree?.started(item.prepared.token, item.prepared.path);
          drag(item.prepared.token);
        } else
          toastManager.add({
            type: "error",
            title: "Could not drag the file",
            description: item.error ?? "Use Copy file instead.",
          });
      };
      if (item.prepared) return start();
      return item.ready.then(start);
    },
  };
}
