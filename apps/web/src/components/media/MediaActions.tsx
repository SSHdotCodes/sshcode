import type { MediaActionId } from "@t3tools/client-runtime/media-actions";
import {
  mediaReferenceFileName,
  type MediaReference,
} from "@t3tools/client-runtime/media-reference";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  type AssetResource,
  type ChatImageOriginal,
  type ContextMenuItem,
  type EnvironmentId,
  type ImageAttachmentDimensions,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { canCopyFile, copyKeptFile } from "../../lib/copyFile";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { assetEnvironment } from "../../state/assets";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession, readPreparedConnection } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { downloadMedia, readMediaResponse, readMediaPng } from "./mediaContent";

export interface MediaActionSource {
  readonly kind: "image" | "video" | "audio";
  readonly name: string;
  readonly src: string | null;
  readonly reference?: MediaReference;
  readonly asset?: { readonly environmentId: EnvironmentId; readonly resource: AssetResource };
  /** The computer whose chat shows this, for a source without an `asset` of its own. */
  readonly environmentId?: EnvironmentId;
  readonly original?: ChatImageOriginal & {
    readonly src: string | null;
    readonly asset?: { readonly environmentId: EnvironmentId; readonly resource: AssetResource };
    readonly sentSize?: ImageAttachmentDimensions;
  };
  readonly onOpenFile?: () => void;
}

export function mediaActionByteSource(source: MediaActionSource): MediaActionSource {
  if (!source.original) return source;
  const { asset: _asset, original, ...rest } = source;
  return {
    ...rest,
    name: original.name,
    src: original.src,
    ...(original.asset ? { asset: original.asset } : {}),
  };
}

/** Copying and drawing decode the picture here, which HEIC does not allow; the sent copy stands in. */
function mediaDecodableSource(source: MediaActionSource): MediaActionSource {
  const mimeType = source.original?.mimeType;
  if (mimeType !== "image/heic" && mimeType !== "image/heif") return mediaActionByteSource(source);
  const { original: _original, ...sent } = source;
  return sent;
}

export function mediaFileName(source: MediaActionSource): string {
  return (
    (source.reference && mediaReferenceFileName(source.reference)) || source.name || source.kind
  );
}

/** The file's path or address, or its stand-in while recording. */
function useMediaLabel({ reference, name }: MediaActionSource) {
  const path = reference?.kind === "file" ? reference.path : (reference?.url ?? name);
  return usePrivacyLabel()("File", path, path);
}

/** An explicit action may ask the server while its grant is still unresolved. */
function allowsHostMedia(session: SessionGrantInput | null) {
  return session === null || sessionGrantsScope(session, AuthFilesystemReadScope);
}

function canReadHostMedia(environmentId: EnvironmentId | null): boolean {
  if (environmentId === null) return true;
  const result = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  return result._tag !== "Failure" && allowsHostMedia(Option.getOrNull(AsyncResult.value(result)));
}

/** Explicit byte operations get fresh capabilities without replacing a player's active source. */
/** Exported for tests that drive the byte operations without the menu. */
export function useMediaActions(source: MediaActionSource) {
  const byteSource = useMemo(() => mediaActionByteSource(source), [source]);
  const hostEnvironmentId =
    byteSource.asset &&
    (byteSource.asset.resource._tag === "workspace-file" ||
      byteSource.asset.resource._tag === "media-file")
      ? byteSource.asset.environmentId
      : null;
  const fileSession = useEnvironmentQuery(
    hostEnvironmentId === null ? null : environmentSession.sessionStateAtom(hostEnvironmentId),
  );
  const canReadMedia =
    hostEnvironmentId === null ||
    (fileSession.error === null && fileSession.data !== null && allowsHostMedia(fileSession.data));
  const assertCanReadMedia = useCallback(() => {
    if (!canReadHostMedia(hostEnvironmentId)) {
      throw new Error("This connection cannot read host files.");
    }
  }, [hostEnvironmentId]);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const resolveAsset = useCallback(
    async (target: MediaActionSource) => {
      assertCanReadMedia();
      if (!target.asset) {
        if (!target.src) throw new Error("This media is unavailable. Try reopening the preview.");
        return { url: target.src, fileRevision: undefined };
      }
      const { environmentId, resource } = target.asset;
      const connection = readPreparedConnection(environmentId);
      if (!connection) throw new Error("Reconnect to this computer and try again.");
      const result = await createAssetUrl({ environmentId, input: { resource } });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      assertCanReadMedia();
      const url = resolveAssetUrl(connection.httpBaseUrl, result.value.relativeUrl);
      if (!url) throw new Error("The computer returned an invalid media URL.");
      return { url, fileRevision: result.value.fileRevision };
    },
    [createAssetUrl, assertCanReadMedia],
  );
  const actionAsset = useCallback(() => resolveAsset(byteSource), [resolveAsset, byteSource]);
  const actionUrl = useCallback(async () => (await actionAsset()).url, [actionAsset]);
  const decodableUrl = useCallback(
    async () => (await resolveAsset(mediaDecodableSource(source))).url,
    [resolveAsset, source],
  );
  const save = useCallback(async () => {
    await downloadMedia(await actionUrl(), mediaFileName(byteSource));
  }, [actionUrl, byteSource]);
  const copyFile = useCallback(
    () => copyKeptFile(mediaFileName(byteSource), async () => readMediaResponse(await actionUrl())),
    [actionUrl, byteSource],
  );
  const copyImage = useCallback(async () => {
    assertCanReadMedia();
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      throw new Error(
        "Image copying is unavailable. Use a secure browser connection or save the image.",
      );
    }
    // Start the clipboard write in the user gesture; fetching/decoding may finish later.
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": decodableUrl().then(readMediaPng) }),
    ]);
  }, [decodableUrl, assertCanReadMedia]);
  return { save, copyFile, copyImage, canReadMedia, assertCanReadMedia, actionAsset, decodableUrl };
}

type MediaByteAction = "save" | "copy-image";

function mediaByteActionProgressToast(action: MediaByteAction, noun: string) {
  return {
    type: "loading" as const,
    title: action === "save" ? `Preparing ${noun} download…` : "Copying image…",
  };
}

function mediaByteActionSuccessToast(action: MediaByteAction) {
  return {
    type: "success" as const,
    title: action === "save" ? "Download started" : "Image copied",
  };
}

/**
 * Visible Save and Copy buttons for a lightbox caption, with the same toasts
 * as the media context menu. Copy is offered for images only.
 */
export function MediaActionButtons({
  source,
  onSuccess,
  renderButton,
}: {
  source: MediaActionSource;
  onSuccess?: () => void;
  /** Renders one control; the caller owns its look. */
  renderButton: (input: {
    readonly action: MediaByteAction;
    readonly label: string;
    readonly disabled: boolean;
    readonly onClick: () => void;
  }) => ReactElement;
}) {
  const { save, copyImage, canReadMedia } = useMediaActions(source);
  const noun = source.kind;
  const unavailable = !canReadMedia || (source.src === null && source.asset === undefined);
  const canCopyImage =
    source.kind === "image" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.clipboard?.write) &&
    typeof ClipboardItem !== "undefined";
  const run = async (action: MediaByteAction) => {
    const progressToast = toastManager.add(mediaByteActionProgressToast(action, noun));
    try {
      await (action === "save" ? save() : copyImage());
      onSuccess?.();
      toastManager.update(progressToast, mediaByteActionSuccessToast(action));
    } catch (error) {
      toastManager.update(
        progressToast,
        stackedThreadToast({
          type: "error",
          title: action === "save" ? `Could not save ${noun}` : "Could not copy image",
          description: error instanceof Error ? error.message : "The media action failed.",
        }),
      );
    }
  };
  return (
    <>
      {renderButton({
        action: "save",
        label: `Save ${noun}`,
        disabled: unavailable,
        onClick: () => void run("save"),
      })}
      {source.kind === "image"
        ? renderButton({
            action: "copy-image",
            label: "Copy image",
            disabled: unavailable || !canCopyImage,
            onClick: () => void run("copy-image"),
          })
        : null}
    </>
  );
}

/** Adds source-aware actions and a tooltip to the existing media element without a layout wrapper. */
export function MediaActions({
  source,
  children,
}: {
  source: MediaActionSource;
  children: ReactElement;
}) {
  const { save, copyFile, copyImage, canReadMedia, assertCanReadMedia } = useMediaActions(source);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const menuOpen = useRef(false);
  const reference = source.reference;
  const tooltip = useMediaLabel(source);

  const showMenu = async (position: { x: number; y: number }) => {
    const api = readLocalApi();
    if (!api || menuOpen.current) return;
    setTooltipOpen(false);
    let failureTitle = "Could not open media menu";
    let progressToast: ReturnType<typeof toastManager.add> | undefined;
    try {
      const noun = source.kind;
      const unavailable = !canReadMedia || (source.src === null && source.asset === undefined);
      const canCopyImage =
        typeof navigator !== "undefined" &&
        Boolean(navigator.clipboard?.write) &&
        typeof ClipboardItem !== "undefined";
      const items: ContextMenuItem<MediaActionId | "copy-file">[] = [];
      if (reference?.kind === "file") {
        items.push({ id: "copy-full-path", label: "Copy full path" });
        if (reference.relativePath)
          items.push({ id: "copy-relative-path", label: "Copy relative path" });
      } else if (reference?.kind === "url") {
        items.push({ id: "copy-url", label: "Copy URL" });
      }
      if (source.onOpenFile)
        items.push({ id: "open-file", label: "Open in file viewer", disabled: !canReadMedia });
      items.push({ id: "save", label: `Save ${noun}`, disabled: unavailable });
      if (source.kind === "image") {
        items.push({
          id: "copy-image",
          label: "Copy image",
          disabled: unavailable || !canCopyImage,
        });
      }
      if (canCopyFile(source.asset?.environmentId ?? source.environmentId))
        items.push({ id: "copy-file", label: "Copy file", disabled: unavailable });

      menuOpen.current = true;
      // Free again once a choice is made: a save of a large file can go on for long after it.
      const openMenu = async () => api.contextMenu.show(items, position);
      const action = await openMenu().finally(() => {
        menuOpen.current = false;
      });
      if (!action) return;
      failureTitle = `Could not ${items.find((item) => item.id === action)?.label.toLowerCase() ?? "complete media action"}`;
      const text =
        action === "copy-full-path" && reference?.kind === "file"
          ? reference.path
          : action === "copy-relative-path" && reference?.kind === "file"
            ? reference.relativePath
            : action === "copy-url" && reference?.kind === "url"
              ? reference.url
              : undefined;
      if (text !== undefined) {
        await writeTextToClipboard(text, reference?.kind === "file" ? "file path" : "URL");
        toastManager.add({
          type: "success",
          title: action === "copy-url" ? "URL copied" : "Path copied",
        });
      } else if (action === "open-file") {
        assertCanReadMedia();
        source.onOpenFile?.();
      } else if (action === "copy-file") {
        void copyFile();
      } else if (action === "save" || action === "copy-image") {
        progressToast = toastManager.add(mediaByteActionProgressToast(action, noun));
        await (action === "save" ? save() : copyImage());
        toastManager.update(progressToast, mediaByteActionSuccessToast(action));
      }
    } catch (error) {
      const toast = stackedThreadToast({
        type: "error",
        title: failureTitle,
        description: error instanceof Error ? error.message : "The media action failed.",
      });
      if (progressToast) toastManager.update(progressToast, toast);
      else toastManager.add(toast);
    }
  };

  return (
    <Tooltip open={tooltipOpen} onOpenChange={setTooltipOpen}>
      <TooltipTrigger
        render={children}
        tabIndex={0}
        onContextMenu={(event) => {
          if (event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          const bounds = event.currentTarget.getBoundingClientRect();
          void showMenu(
            event.clientX === 0 && event.clientY === 0
              ? { x: bounds.left, y: bounds.bottom }
              : { x: event.clientX, y: event.clientY },
          );
        }}
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          const bounds = event.currentTarget.getBoundingClientRect();
          void showMenu({ x: bounds.left, y: bounds.bottom });
        }}
      />
      <TooltipPopup variant="code">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
