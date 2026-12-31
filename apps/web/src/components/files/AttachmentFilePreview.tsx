import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { lazyWithPreload } from "~/lib/lazyWithPreload";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { isNotebookFile } from "@t3tools/shared/notebookPreview";
import { frontMatterAsCode } from "@t3tools/shared/markdownFrontMatter";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { readFilePreviewResponse } from "@t3tools/client-runtime/file-preview";
import { filePreviewKind, FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import { ChevronRightIcon, DownloadIcon, Trash2Icon, WrapTextIcon, XIcon } from "lucide-react";
import { Check, Code2, Copy, Eye, Table2 } from "lucide";
import { useEffect, useMemo, useRef, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useEnvironmentObjectUrl } from "~/assets/useEnvironmentObjectUrl";
import ChatMarkdown from "~/components/ChatMarkdown";
import { cancelDetachedImage } from "../media/cancelDetachedImage";
import { mediaDownloadRef } from "../media/releaseDetachedMedia";
import { MorphIcon } from "~/components/MorphIcon";
import { ScrollArea } from "~/components/ui/scroll-area";
import { toastManager } from "~/components/ui/toast";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useKeptScrollTop } from "~/hooks/useKeptScrollTop";
import { useClientSettings, useUpdateClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { fileDragProps } from "~/lib/fileDrag";
import { downloadBlob } from "~/lib/environmentDownload";
import { environmentFetch } from "~/lib/environmentFetch";

import { AudioPreview } from "./AudioPreview";
import { BrowserDocumentFrame } from "./BrowserDocumentFrame";
import { DelimitedTablePreview } from "./DelimitedTablePreview";
import { NotebookPreview } from "./NotebookPreview";
import { useAttachmentHtmlScripts, WorkspaceHtmlScriptsBar } from "./WorkspaceHtmlScripts";
import {
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNoPreview,
  FileSurfaceNotice,
} from "./fileSurfaceChrome";

/** Signed asset URLs live for an hour; treat anything older than this as worth re-minting. */
const STALE_URL_MS = 5 * 60_000;

/** Highlighted read-only source, loaded on demand so message rendering never waits on the highlighter. */
export const ReadOnlySourcePreview = lazyWithPreload(
  () => import("./ReadOnlySourcePreview").then((module) => module.default),
  { placeholder: <FileSurfaceLoading className="p-4" /> },
);

function renderedToggleLabel(
  mode: "markdown" | "html" | "table" | "notebook",
  rendered: boolean,
): string {
  if (mode === "markdown") return rendered ? "Show markdown source" : "Show rendered markdown";
  if (mode === "table") return rendered ? "Show source" : "Show table";
  if (mode === "notebook") return rendered ? "Show source" : "Show notebook";
  return rendered ? "Show HTML source" : "Show rendered page";
}

/** Every browser draws these. Others, such as TIFF and HEIC, only some do. */
const UNIVERSAL_IMAGE_MIME_TYPE =
  /^image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml|x-icon|vnd\.microsoft\.icon)$/i;

/**
 * A captured attachment shown with the same chrome as a workspace file: one
 * header row with crumbs and icon actions, then the document. Captured bytes
 * are viewed independently of similarly named files in the workspace.
 */
export function AttachmentFilePreview(props: {
  name: string;
  mimeType: string;
  /** Zero when unknown. */
  sizeBytes: number;
  file?: Blob | null;
  asset?: { environmentId: EnvironmentId; attachmentId: string };
  /** An agent's HTML render, shown in the app theme. */
  htmlRender?: boolean;
  /** The thread an HTML render's links open beside. */
  threadRef?: ScopedThreadRef;
  /** First crumb: where the file comes from. */
  origin?: string;
  onRemove?: () => void;
  onClose?: () => void;
}) {
  const fileLabel = usePrivacyLabel()("File", props.name, props.name);
  const [undrawable, setUndrawable] = useState(false);
  const kind = undrawable ? "unsupported" : filePreviewKind(props);
  const delimiter = filePreviewDelimiter(props);
  const renderedMode =
    kind === "markdown"
      ? "markdown"
      : kind === "html"
        ? "html"
        : delimiter
          ? "table"
          : kind === "text" && isNotebookFile(props.name)
            ? "notebook"
            : null;
  const attachmentId = props.asset?.attachmentId;
  const dragProps = props.asset
    ? fileDragProps({
        environmentId: props.asset.environmentId,
        attachment: {
          id: props.asset.attachmentId,
          name: props.name,
          mimeType: props.mimeType,
          sizeBytes: props.sizeBytes,
        },
      })
    : undefined;
  const placeKey = props.asset ? JSON.stringify(props.asset) : null;
  const keptScrollTop = useKeptScrollTop(placeKey);
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: props.name });
  const resource = useMemo(
    () =>
      attachmentId
        ? {
            _tag: "attachment" as const,
            attachmentId,
            fileName: props.name,
            mimeType: props.mimeType,
            disposition: "inline" as const,
          }
        : null,
    [attachmentId, props.name, props.mimeType],
  );
  const refresh = useAssetUrlRefresh(
    props.file ? null : (props.asset?.environmentId ?? null),
    props.file ? null : resource,
  );
  const downloadResource = useMemo(
    () => (resource ? { ...resource, disposition: "attachment" as const } : null),
    [resource],
  );
  const prepareDownload = useAssetUrlRefresh(props.asset?.environmentId ?? null, downloadResource);
  const [saving, setSaving] = useState(false);
  const [localUrl, setLocalUrl] = useState<string | null>(null);
  const [remoteUrl, setRemoteUrl] = useState<string | null>(null);
  const [rendered, setRendered] = useState(true);
  const [scriptsAllowed, setScriptsAllowed] = useAttachmentHtmlScripts(
    props.asset,
    props.file ?? null,
  );
  const [revision, setRevision] = useState(0);
  const [content, setContent] = useState<{ text: string; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Reading source is a separate failure from loading the file: a rendered HTML page can be
  // fine while its bytes are not UTF-8, and switching back to the page must not stay stuck.
  const [contentError, setContentError] = useState<string | null>(null);
  const authorizedAt = useRef(0);
  useEffect(() => {
    if (!props.file) return;
    const url = URL.createObjectURL(props.file);
    // oxlint-disable-next-line react/set-state-in-effect -- Publish an object URL only after its cleanup is registered for this Blob.
    setLocalUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [props.file]);
  useEffect(() => {
    if (props.file) return;
    let cancelled = false;
    // Await a fresh signed URL: cached links can expire while the client is suspended.
    // oxlint-disable-next-line react/set-state-in-effect -- A new preview request clears its previous URL and error.
    setRemoteUrl(null);
    setError(null);
    void refresh()
      .then((url) => {
        if (cancelled) return;
        if (!url) throw new Error("Reconnect to the computer and try again.");
        authorizedAt.current = Date.now();
        setRemoteUrl(url);
      })
      .catch((cause: unknown) => {
        if (!cancelled)
          setError(cause instanceof Error ? cause.message : "The attachment is unavailable.");
      });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry must reauthorize the remote file.
  }, [props.file, refresh, revision]);
  const url = props.file ? localUrl : remoteUrl;
  const media = useEnvironmentObjectUrl(kind === "image" || kind === "video" ? url : null);
  const needsText = kind === "text" || kind === "markdown" || (kind === "html" && !rendered);
  useEffect(() => {
    if (!needsText || !url) return;
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- A new external resource must clear the previous response before loading.
    setContent(null);
    setContentError(null);
    const file = props.file;
    void (async () => {
      // A signed URL minted when the file opened may have expired by the time the user
      // switches to source. Publish its replacement so later mode switches use it too.
      if (!file && Date.now() - authorizedAt.current > STALE_URL_MS) {
        const target = await refresh();
        if (controller.signal.aborted) return;
        if (!target) throw new Error("Reconnect to the computer and try again.");
        authorizedAt.current = Date.now();
        if (target !== url) {
          setRemoteUrl(target);
          // The URL change restarts this effect; fetch once with the new authorization.
          return;
        }
      }
      const response = file
        ? { ok: true, body: file.stream() }
        : await environmentFetch(url, {
            signal: controller.signal,
            ...(props.sizeBytes > 0
              ? { headers: { Range: `bytes=0-${FILE_TEXT_PREVIEW_MAX_BYTES}` } }
              : {}),
            cache: revision === 0 ? "default" : "reload",
          });
      const result = await readFilePreviewResponse(response, controller.signal);
      if (!controller.signal.aborted) setContent(result);
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted)
        setContentError(cause instanceof Error ? cause.message : "Could not load this file.");
    });
    return () => controller.abort();
  }, [url, needsText, revision, props.sizeBytes, props.file, refresh]);
  const failure = error ?? (needsText ? contentError : null) ?? media.error?.message ?? null;
  const wordWrap = useClientSettings((settings) => settings.wordWrap);
  const updateClientSettings = useUpdateClientSettings();
  // Only the raw-text body honours word wrap. A rendered table or Markdown lays itself out,
  // so offering the toggle there would be a control that visibly does nothing.
  const showsRawText =
    failure === null && needsText && content !== null && !(renderedMode && rendered);

  const save = () => {
    setSaving(true);
    void (async () => {
      try {
        if (props.file) {
          downloadBlob(props.file, props.name);
        } else {
          const target = await prepareDownload();
          if (!target) throw new Error("Reconnect to the computer and try again.");
          const response = await environmentFetch(target);
          if (!response.ok) throw new Error("The file could not be loaded. Try again.");
          downloadBlob(await response.blob(), props.name);
        }
      } catch (cause) {
        toastManager.add({
          type: "error",
          title: "Could not save file",
          description: cause instanceof Error ? cause.message : "Please try again.",
        });
      } finally {
        setSaving(false);
      }
    })();
  };

  const body = failure ? (
    <FileSurfaceFailure
      message={failure}
      onRetry={() => {
        // Clearing first lets a local Blob preview remount: its URL never changes, so the
        // revision bump alone would re-render the same failed element.
        setError(null);
        setRevision((value) => value + 1);
      }}
    />
  ) : !url || (needsText && !content) || ((kind === "image" || kind === "video") && !media.url) ? (
    <FileSurfaceLoading />
  ) : needsText && content ? (
    delimiter && rendered ? (
      <DelimitedTablePreview
        name={fileLabel}
        text={content.text}
        delimiter={delimiter}
        placeKey={placeKey}
      />
    ) : kind === "markdown" && rendered ? (
      <ScrollArea ref={keptScrollTop} className="min-h-0 flex-1">
        <ChatMarkdown
          text={frontMatterAsCode(content.text)}
          cwd={undefined}
          className="mx-auto max-w-4xl px-6 py-5"
        />
      </ScrollArea>
    ) : renderedMode === "notebook" && rendered ? (
      <NotebookPreview
        name={fileLabel}
        text={content.text}
        placeKey={placeKey}
        cwd={undefined}
        source={<ReadOnlySourcePreview name={props.name} text={content.text} placeKey={placeKey} />}
      />
    ) : (
      <ReadOnlySourcePreview name={props.name} text={content.text} placeKey={placeKey} />
    )
  ) : kind === "pdf" || kind === "html" ? (
    kind === "html" && props.htmlRender !== true ? (
      <>
        <WorkspaceHtmlScriptsBar allowed={scriptsAllowed} onChange={setScriptsAllowed} />
        <BrowserDocumentFrame
          key={String(scriptsAllowed)}
          src={url}
          title={fileLabel}
          pdf={false}
          htmlRender={false}
          scriptsAllowed={scriptsAllowed}
          threadRef={props.threadRef}
        />
      </>
    ) : (
      <BrowserDocumentFrame
        src={url}
        title={fileLabel}
        pdf={kind === "pdf"}
        htmlRender={props.htmlRender === true}
        threadRef={props.threadRef}
      />
    )
  ) : kind === "audio" ? (
    <AudioPreview
      src={url}
      name={fileLabel}
      revision={
        props.asset
          ? `${props.asset.environmentId}:${props.asset.attachmentId}:${revision}`
          : `local:${localUrl}:${revision}`
      }
      onError={() => setError("Could not load audio.")}
    />
  ) : kind === "video" ? (
    <div className="flex min-h-0 flex-1 items-center justify-center bg-black">
      <video
        ref={mediaDownloadRef}
        controls
        playsInline
        src={media.url ?? undefined}
        aria-label={fileLabel}
        className="max-h-full max-w-full"
        onError={() => setError("Could not load video.")}
      />
    </div>
  ) : kind === "image" ? (
    // oxlint-disable-next-line t3code/require-centered-scroll-gutter -- The image is capped at max-h-full max-w-full, so this never scrolls.
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
      <img
        ref={cancelDetachedImage}
        {...dragProps}
        src={media.url ?? undefined}
        alt={fileLabel}
        className="max-h-full max-w-full object-contain"
        onError={() => {
          const foreignFormat =
            /^image\//i.test(props.mimeType) && !UNIVERSAL_IMAGE_MIME_TYPE.test(props.mimeType);
          if (foreignFormat) setUndrawable(true);
          else setError("Could not load image.");
        }}
      />
    </div>
  ) : (
    <FileSurfaceNoPreview name={props.name} />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className={cn(FILE_SURFACE_SUBHEADER_CLASS)} data-surface-subheader>
        <div className="flex min-w-0 flex-1 items-center text-xs">
          <span className="shrink-0 px-0.5 text-muted-foreground">
            {props.origin ?? "Attachment"}
          </span>
          <ChevronRightIcon className="mx-1 size-3.5 shrink-0 text-muted-foreground/60" />
          <span
            aria-current="page"
            {...dragProps}
            className="min-w-0 truncate px-0.5 font-medium text-foreground"
          >
            {fileLabel}
          </span>
          {props.sizeBytes > 0 ? (
            <span className="ml-2 shrink-0 text-muted-foreground">
              {formatAttachmentSize(props.sizeBytes)}
            </span>
          ) : null}
        </div>
        {renderedMode ? (
          <FileSurfaceAction
            label={renderedToggleLabel(renderedMode, rendered)}
            pressed={rendered}
            onPress={() => setRendered((value) => !value)}
          >
            <MorphIcon
              className="size-3.5"
              icon={rendered ? Code2 : renderedMode === "table" ? Table2 : Eye}
            />
          </FileSurfaceAction>
        ) : null}
        {showsRawText ? (
          <FileSurfaceAction
            label={wordWrap ? "Disable word wrap" : "Enable word wrap"}
            pressed={wordWrap}
            onPress={() => updateClientSettings({ wordWrap: !wordWrap })}
          >
            <WrapTextIcon className="size-3.5" />
          </FileSurfaceAction>
        ) : null}
        {content ? (
          <FileSurfaceAction
            label={isCopied ? "Copied" : content.truncated ? "Copy preview" : "Copy contents"}
            onPress={() => copyToClipboard(content.text, undefined)}
          >
            <MorphIcon className="size-3.5" icon={isCopied ? Check : Copy} />
          </FileSurfaceAction>
        ) : null}
        {url ? (
          <FileSurfaceAction
            label={saving ? "Preparing file…" : "Save file"}
            disabled={saving}
            onPress={save}
          >
            <DownloadIcon className="size-3.5" />
          </FileSurfaceAction>
        ) : null}
        {props.onRemove ? (
          <FileSurfaceAction label="Remove from draft" onPress={props.onRemove}>
            <Trash2Icon className="size-3.5" />
          </FileSurfaceAction>
        ) : null}
        {props.onClose ? (
          <FileSurfaceAction label="Close" onPress={props.onClose}>
            <XIcon className="size-3.5" />
          </FileSurfaceAction>
        ) : null}
      </div>
      {content?.truncated ? (
        <FileSurfaceNotice>
          Preview limited to the first 1 MB
          {props.sizeBytes > 0 ? ` of a ${props.sizeBytes.toLocaleString()} byte file` : ""}. Save
          the file to read it in full.
        </FileSurfaceNotice>
      ) : null}
      {body}
    </div>
  );
}
