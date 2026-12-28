import { canCopyFile } from "../../lib/copyFile";
import { fileDragProps } from "../../lib/fileDrag";
import { environmentFetch } from "../../lib/environmentFetch";
import {
  DESKTOP_MEDIA_MAX_BYTES,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import { readEnvironmentScope, readPreparedConnection } from "../../state/session";
import { mediaMimeType } from "@t3tools/shared/filePreview";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  useMemo,
} from "react";
import { toastManager } from "../ui/toast";
import { mediaActionByteSource, useMediaActions, type MediaActionSource } from "./MediaActions";

/** Read at most the native bridge's limit, even when a server omits Content-Length. */
export async function readBoundedDesktopMedia(
  url: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const response = await environmentFetch(url, { signal });
  if (!response.ok || response.headers.get("content-type")?.toLowerCase().startsWith("text/html")) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("Media could not be loaded.");
  }
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > DESKTOP_MEDIA_MAX_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("Media is too large to drag or preview.");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Media could not be loaded.");
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) {
    onAbort();
    reader.releaseLock();
    throw new Error("Media download stopped.");
  }
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (signal.aborted) throw new Error("Media download stopped.");
      if (next.done) break;
      total += next.value.byteLength;
      if (total > DESKTOP_MEDIA_MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new Error("Media is too large to drag or preview.");
      }
      chunks.push(next.value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  if (!total) throw new Error("Media is empty.");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

let activePreparations = 0;
const MAX_ACTIVE_PREPARATIONS = 2;

export function desktopMediaEnabled() {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return (
    bridge?.getClientPlatform?.() === "darwin" &&
    !!bridge.prepareDesktopMedia &&
    !!bridge.dragDesktopMedia &&
    !!bridge.previewDesktopMedia
  );
}

/** A drag or Quick Look can request the original. Hovering never does. */
export function useDesktopMedia(source: MediaActionSource, mimeType?: string) {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const enabled = desktopMediaEnabled();
  const { actionAsset, assertCanReadMedia, canReadMedia } = useMediaActions(source);
  const byteSource = useMemo(() => mediaActionByteSource(source), [source]);
  const resource = byteSource.asset?.resource;
  const tag = resource?._tag;
  const hostFile =
    tag === "workspace-file" || tag === "media-file" || tag === "draft-workspace-file";
  const byteName =
    source.original?.name ??
    (resource?._tag === "attachment" ? resource.fileName : undefined) ??
    byteSource.name;
  const smallOriginal = !!source.original && source.original.sizeBytes <= 1024 * 1024;
  const byteMimeType = source.original?.mimeType ?? mimeType;
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const token = useRef<{
    value: string;
    expiresAt: number;
    fileRevision: string | undefined;
  } | null>(null);
  const openPreview = useRef<string | null>(null);
  const generation = useRef(0);
  const pending = useRef<Promise<string | null> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const dragging = useRef<AbortController | null>(null);
  const sendingToMac = useRef<AbortController | null>(null);
  const press = useRef<AbortController | null>(null);
  const recheckBackup = useRef<{
    value: string;
    expiresAt: number;
    fileRevision: string | undefined;
  } | null>(null);
  const assertDesktopMediaAccess = useCallback(() => {
    assertCanReadMedia();
    if (!byteSource.asset) return;
    const { environmentId } = byteSource.asset;
    const scope = hostFile ? AuthFilesystemReadScope : AuthOrchestrationReadScope;
    if (!readPreparedConnection(environmentId) || !readEnvironmentScope(environmentId, scope))
      throw new Error("This connection cannot read media.");
  }, [assertCanReadMedia, byteSource.asset, hostFile]);
  const sourceKey = JSON.stringify([
    byteName,
    byteSource.kind,
    byteSource.src,
    byteSource.asset?.environmentId,
    byteSource.asset?.resource,
    byteMimeType,
  ]);
  useEffect(() => {
    generation.current += 1;
    token.current = null;
    recheckBackup.current = null;
    pending.current = null;
    setStatus("idle");
    setError(null);
    return () => {
      generation.current += 1;
      press.current?.abort();
      press.current = null;
      dragging.current?.abort();
      dragging.current = null;
      controller.current?.abort();
      controller.current = null;
      pending.current = null;
      recheckBackup.current = null;
      if (openPreview.current)
        void bridge?.closeDesktopMediaPreview?.(openPreview.current).catch(() => undefined);
      openPreview.current = null;
    };
  }, [sourceKey]);
  const prepare = useCallback(
    (recheck?: boolean): Promise<string | null> => {
      if (!enabled || !canReadMedia || !bridge?.prepareDesktopMedia) return Promise.resolve(null);
      const previous = token.current;
      if (!recheck && previous && previous.expiresAt > Date.now())
        return Promise.resolve(previous.value);
      // Drag can start before the new revision arrives. Take the old file out of reach first,
      // but remember it so a click that aborts the recheck does not throw away a valid copy.
      recheckBackup.current =
        recheck && previous && previous.expiresAt > Date.now() ? previous : null;
      token.current = null;
      if (pending.current) {
        if (!recheck) return pending.current;
        controller.current?.abort();
        pending.current = null;
        dragging.current?.abort();
        dragging.current = null;
      }
      if (activePreparations >= MAX_ACTIVE_PREPARATIONS) {
        setStatus("error");
        setError("Another media item is preparing. Try again.");
        return Promise.resolve(null);
      }
      activePreparations += 1;
      let slotReleased = false;
      const releaseSlot = () => {
        if (slotReleased) return;
        slotReleased = true;
        activePreparations -= 1;
      };
      const abort = new AbortController();
      abort.signal.addEventListener("abort", releaseSlot, { once: true });
      controller.current = abort;
      setStatus("loading");
      setError(null);
      const task = (async () => {
        const { url, fileRevision } = await actionAsset();
        if (abort.signal.aborted) return null;
        // Once the revision is known, a click or blur must not restore a superseded copy.
        recheckBackup.current = null;
        if (
          fileRevision &&
          previous?.fileRevision === fileRevision &&
          previous.expiresAt > Date.now()
        ) {
          token.current = previous;
          setStatus("ready");
          return previous.value;
        }
        const bytes = await readBoundedDesktopMedia(url, abort.signal);
        assertDesktopMediaAccess();
        if (abort.signal.aborted) return null;
        const name = byteName || byteSource.kind;
        const type =
          byteMimeType ??
          mediaMimeType(name) ??
          mediaMimeType(url) ??
          (byteSource.kind === "image" ? "image/*" : "video/mp4");
        sendingToMac.current = abort;
        const prepared = await bridge.prepareDesktopMedia!({ name, mimeType: type, bytes });
        if (abort.signal.aborted) return null;
        token.current = { value: prepared, expiresAt: Date.now() + 9 * 60 * 1000, fileRevision };
        setStatus("ready");
        return prepared;
      })()
        .catch((cause: unknown) => {
          if (!abort.signal.aborted) {
            recheckBackup.current = null;
            setStatus("error");
            setError(cause instanceof Error ? cause.message : "Media could not be prepared.");
          }
          return null;
        })
        .finally(() => {
          releaseSlot();
          if (sendingToMac.current === abort) sendingToMac.current = null;
          if (pending.current === task) pending.current = null;
        });
      pending.current = task;
      return task;
    },
    [
      enabled,
      canReadMedia,
      bridge,
      actionAsset,
      assertDesktopMediaAccess,
      byteName,
      byteSource.kind,
      byteMimeType,
    ],
  );
  const linkedDrag = useCallback(() => {
    const asset = byteSource.asset;
    if (
      !asset ||
      !bridge?.copyFile?.prepareOriginalDrag ||
      !canReadMedia ||
      !canCopyFile(asset.environmentId) ||
      (asset.resource._tag !== "media-file" && asset.resource._tag !== "workspace-file")
    )
      return;
    return fileDragProps({
      environmentId: asset.environmentId,
      threadId: asset.resource.threadId,
      absolutePath: asset.resource.path,
    });
  }, [bridge, byteSource.asset, canReadMedia]);

  const onMouseDown = useCallback(
    (event: MouseEvent) => {
      if (event.button !== 0 || (!hostFile && !smallOriginal) || linkedDrag()) return;
      press.current?.abort();
      press.current = null;
      void prepare(hostFile);
      if (!pending.current) return;
      // A click only looks at it. What it began to fetch for a drag stops with it.
      const started = pending.current;
      const pressAbort = new AbortController();
      press.current = pressAbort;
      const cancelPress = () => {
        pressAbort.abort();
        if (press.current === pressAbort) press.current = null;
        if (dragging.current || pending.current !== started) return;
        const backup = recheckBackup.current;
        recheckBackup.current = null;
        if (backup && backup.expiresAt > Date.now()) token.current = backup;
        controller.current?.abort();
        pending.current = null;
        setStatus(token.current ? "ready" : "idle");
      };
      window.addEventListener("mouseup", cancelPress, { capture: true, signal: pressAbort.signal });
      window.addEventListener("blur", cancelPress, { signal: pressAbort.signal });
    },
    [prepare, hostFile, smallOriginal, linkedDrag],
  );
  const onDragStart = useCallback(
    (event: DragEvent) => {
      if (!enabled) return;
      const file = linkedDrag();
      if (file) return file.onDragStart(event);
      event.preventDefault();
      press.current?.abort();
      press.current = null;
      const allowed = () => {
        try {
          assertDesktopMediaAccess();
          return true;
        } catch {
          token.current = null;
          setStatus("error");
          setError("This connection cannot read media.");
          return false;
        }
      };
      if (!allowed()) return;
      if (token.current && token.current.expiresAt > Date.now()) {
        bridge?.dragDesktopMedia?.(token.current.value);
        return;
      }

      // A fast drag can outrun the download. Only hand it to Finder while still held.
      dragging.current?.abort();
      const gesture = new AbortController();
      dragging.current = gesture;
      const cancel = (showHint: boolean) => {
        gesture.abort();
        if (dragging.current !== gesture) return;
        dragging.current = null;
        // The Mac may already have all the bytes. Keep that copy for the next drag,
        // but never leave an unfinished network read occupying a preparation slot.
        if (pending.current && controller.current !== sendingToMac.current) {
          controller.current?.abort();
          pending.current = null;
          setStatus("idle");
        }
        if (showHint)
          toastManager.add({
            type: "info",
            title: "Drag stopped",
            description: "Try again or use Copy file.",
          });
      };
      const release = () => cancel(true);
      const options = { capture: true, signal: gesture.signal };
      window.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "Escape") cancel(false);
        },
        options,
      );
      window.addEventListener("mouseup", release, options);
      window.addEventListener("blur", release, { signal: gesture.signal });
      window.addEventListener("mousedown", release, options);
      const started = generation.current;
      const timer = setTimeout(release, 5000);
      gesture.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      void prepare().then((ready) => {
        gesture.abort();
        if (dragging.current !== gesture || started !== generation.current || !allowed()) return;
        dragging.current = null;
        if (!ready)
          toastManager.add({
            type: "error",
            title: "Could not drag the file",
            description: "Use Copy file instead.",
          });
        else bridge?.dragDesktopMedia?.(ready);
      });
    },
    [enabled, bridge, prepare, assertDesktopMediaAccess, linkedDrag],
  );
  const onKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (
        !enabled ||
        event.key !== " " ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      const requestGeneration = generation.current;
      void prepare().then(async (ready) => {
        if (!ready || !bridge?.previewDesktopMedia) return;
        try {
          assertDesktopMediaAccess();
          if (!(await bridge.previewDesktopMedia(ready)))
            throw new Error("Media preview is no longer available.");
          if (requestGeneration !== generation.current) {
            await bridge.closeDesktopMediaPreview?.(ready);
            return;
          }
          openPreview.current = ready;
        } catch (cause) {
          setStatus("error");
          setError(cause instanceof Error ? cause.message : "Media preview failed.");
        }
      });
    },
    [enabled, bridge, prepare, assertDesktopMediaAccess],
  );
  return { enabled, status, error, onMouseDown, onDragStart, onKeyDown };
}
