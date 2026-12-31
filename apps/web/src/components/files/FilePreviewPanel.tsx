import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { noPreviewText } from "@t3tools/client-runtime/file-save";
import { filePreviewReadErrorMessage } from "@t3tools/client-runtime/file-read-error";
import { useEnvironmentObjectUrl } from "~/assets/useEnvironmentObjectUrl";
import {
  AuthPreviewOperateScope,
  type EditorId,
  type EnvironmentId,
  type ProjectReadFileError,
  type ProjectReadFileResult,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { isNotebookFile } from "@t3tools/shared/notebookPreview";
import { AuthFilesystemWriteScope } from "@t3tools/contracts";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceVideoPreviewPath,
} from "@t3tools/shared/filePreview";
import {
  DEFAULT_TOKENIZE_MAX_LENGTH,
  getFiletypeFromFileName,
  type FileContents,
  type PostRenderPhase,
  type SelectedLineRange,
} from "@pierre/diffs";
import {
  Editor,
  type EditorChangeEvent,
  type EditorFactory,
  type EditorOptions,
} from "@pierre/diffs/edit";
import type { WorkerPoolManager } from "@pierre/diffs/worker";
import { EditProvider, File, Virtualizer, useWorkerPool } from "@pierre/diffs/react";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { useFilesystemReadAccess } from "~/state/filesystem";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import { CopyIcon, DownloadIcon, FolderTree, Globe2, WrapTextIcon } from "lucide-react";
import { Check, Code2, Copy, Eye, Table2 } from "lucide";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  isBrowserPreviewFile,
  openFileInPreview,
  opensAsEncryptedDownload,
} from "~/browser/openFileInPreview";
import { fileDragProps } from "~/lib/fileDrag";
import { copiesFiles, copyLinkedFile } from "~/lib/copyFile";
import { isEncryptedEnvironmentUrl } from "~/lib/environmentFetch";
import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { useMediaSource } from "../media/useMediaSource";
import { cancelDetachedImage } from "../media/cancelDetachedImage";
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer";
import { MediaActions, type MediaActionSource } from "~/components/media/MediaActions";
import { MorphIcon } from "~/components/MorphIcon";
import { useRemoteOpenState } from "~/remoteOpen";
import { useKeptScrollTop } from "~/hooks/useKeptScrollTop";
import { useClientSettings, useUpdateClientSettings } from "~/hooks/useSettings";
import { useResolvedTheme } from "~/hooks/useTheme";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";
import type { ChatFileAttachment } from "~/types";
import { isAbsolutePath } from "@t3tools/shared/path";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { assetEnvironment } from "~/state/assets";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { useOpenFileReread } from "./useOpenFileReread";
import { useWorkspaceMedia } from "./useWorkspaceMedia";
import { AudioPreview } from "./AudioPreview";
import { BrowserDocumentFrame, isPdfPreviewFile } from "./BrowserDocumentFrame";
import { useWorkspaceHtmlScripts, WorkspaceHtmlScriptsBar } from "./WorkspaceHtmlScripts";
import { DelimitedTablePreview } from "./DelimitedTablePreview";
import type { WorkspaceDiffAction } from "~/fileContextMenu";
import FileBrowserPanel from "./FileBrowserPanel";
import { takeNewFile } from "./projectEntryChanges";
import { observeResize } from "~/lib/observeResize";
import { FileBreadcrumbs } from "./FileBreadcrumbs";
import { findMarkdownHeading } from "~/components/ChatMarkdown";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { markdownHeadingLine, resolveFileMarkdownBaseDir } from "./FileMarkdownPreview.logic";
import { NotebookPreview } from "./NotebookPreview";
import {
  type FileCommentAnnotationEntry,
  type FileCommentAnnotationGroup,
  type FileCommentLineAnnotation,
  formatFileCommentRange,
  nextFileCommentId,
  normalizeFileCommentRange,
  fileCommentsAfterReload,
  fileCommentsInMessageBox,
  remapFileCommentAnnotations,
} from "./fileCommentAnnotations";
import { fileCommentDraftKey, useFileCommentDrafts } from "./fileCommentDrafts";
import { keepEditHistory, resumeEditHistory } from "./fileEditHistory";
import { installFileEditorDismissal } from "./fileEditorDismissal";
import { fileLineCount } from "./fileLineReveal";
import {
  FILE_LINK_REVEAL_UNSAFE_CSS,
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNoPreview,
  FileSurfaceNotice,
} from "./fileSurfaceChrome";
import SourceFilePreview from "./ReadOnlySourcePreview";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { projectFileCacheKey } from "./fileContentRevision";
import {
  copyableFilePreviewContents,
  isMarkdownPreviewFile,
  resolveFilePreviewPath,
  setMarkdownTaskChecked,
  shouldShowFileExplorer,
  workspaceAssetResource,
} from "./filePreviewMode";
import { editBetween } from "./mergeFileEdits";
import { type FilePostRender, useFileLineReveal } from "./useFileLineReveal";
import { useFileSaveCoordinator } from "./useFileSaveCoordinator";
import { useSaveLinkedFile } from "./useSaveLinkedFile";
import {
  getOptimisticProjectFileQueryData,
  getProjectFileContents,
  setProjectFileQueryData,
  useProjectFileQuery,
} from "./projectFilesQueryState";

export interface FilePreviewPanelProps {
  diffForFile?: WorkspaceDiffAction | undefined;
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  relativePath: string | null;
  attachment?: ChatFileAttachment;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  revealLine: number | null;
  revealHeading?: string | undefined;
  revealRequestId: number;
  onOpenFile: (relativePath: string) => void;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  selectedFilePending: boolean;
  workspaceMutationId: string | null;
  /** Changes when Git counts the open file's lines anew (`openFileChange`). */
  fileChange: string | null;
}

const FILE_EXPLORER_STORAGE_KEY = "t3code.fileExplorerOpen";
const RENDER_MARKDOWN_STORAGE_KEY = "t3code.renderMarkdown";
const RENDER_BROWSER_FILE_STORAGE_KEY = "t3code.renderBrowserFile";
const RENDER_TABLE_STORAGE_KEY = "t3code.renderTable";
const RENDER_NOTEBOOK_STORAGE_KEY = "t3code.renderNotebook";
export function WorkspaceImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  /** The thread is a draft the server does not know yet. */
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly alt: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
}) {
  const resource = useMemo(
    () =>
      workspaceAssetResource({
        kind: "workspace-file",
        threadRef: props.threadRef,
        draft: props.draft,
        workspaceRoot: props.workspaceRoot,
        absolutePath: props.absolutePath,
      }),
    [props.threadRef, props.draft, props.workspaceRoot, props.absolutePath],
  );
  const { src, revision, failed, again } = useWorkspaceMedia(
    props.environmentId,
    resource,
    props.workspaceMutationId,
    props.refreshRevision,
  );
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  // A command can finish before a large image has even downloaded.
  const image = useMediaSource(src, revision, {
    failed: failed || failedUrl !== null,
    holdPending: true,
  });
  const { url: imageUrl, error: loadError } = useEnvironmentObjectUrl(image.src);
  if (loadError && image.src !== src) image.reset();
  const actionsSource: MediaActionSource = {
    kind: "image",
    name: props.alt,
    src: imageUrl,
    reference: mediaFileReference(props.absolutePath, props.workspaceRoot),
    asset: { environmentId: props.environmentId, resource },
  };

  if (loadError || failed || (imageUrl !== null && failedUrl === imageUrl)) {
    return (
      <MediaActions source={actionsSource}>
        <div className="flex min-h-0 flex-1 flex-col">
          <FileSurfaceFailure message="Could not load the image." onRetry={again} />
        </div>
      </MediaActions>
    );
  }

  return imageUrl !== null ? (
    // oxlint-disable-next-line t3code/require-centered-scroll-gutter -- The image is capped at max-h-full max-w-full, so this never scrolls.
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
      <MediaActions source={actionsSource}>
        <img
          ref={cancelDetachedImage}
          {...fileDragProps({ ...props.threadRef, absolutePath: props.absolutePath })}
          className="max-h-full max-w-full object-contain"
          src={imageUrl}
          alt={props.alt}
          onLoad={() => setFailedUrl(null)}
          onError={() => {
            image.reset();
            if (image.src === src) setFailedUrl(imageUrl);
          }}
        />
      </MediaActions>
    </div>
  ) : (
    <FileSurfaceLoading label="Loading image…" />
  );
}

interface WorkspaceBrowserPreviewProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  /** The thread is a draft the server does not know yet. */
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly workspaceMutationId: string | null;
}

/**
 * Renders an HTML or PDF file in place from its signed asset URL. HTML runs in
 * a sandboxed frame with an opaque origin, so a page cannot reach the app's
 * session or storage. An HTML file inside the workspace may load sibling
 * assets; every other one is served on its own.
 */
export function WorkspaceBrowserPreview(props: WorkspaceBrowserPreviewProps) {
  const insideWorkspace =
    mediaFileReference(props.absolutePath, props.workspaceRoot).relativePath !== undefined;
  return insideWorkspace && !isPdfPreviewFile(props.absolutePath) ? (
    <WorkspaceHtmlPreview {...props} />
  ) : (
    <SingleDocumentPreview {...props} />
  );
}

/** A document of one file. It loads again only when that file changed, so its reader keeps the page. */
function SingleDocumentPreview(props: WorkspaceBrowserPreviewProps) {
  const [scriptsAllowed, setScriptsAllowed] = useWorkspaceHtmlScripts(
    props.environmentId,
    props.absolutePath,
  );
  const resource = useMemo(
    () =>
      workspaceAssetResource({
        kind: "media-file",
        threadRef: props.threadRef,
        draft: props.draft,
        workspaceRoot: props.workspaceRoot,
        absolutePath: props.absolutePath,
      }),
    [props.threadRef, props.draft, props.workspaceRoot, props.absolutePath],
  );
  const {
    src: latest,
    revision,
    failed,
    again,
  } = useWorkspaceMedia(props.environmentId, resource, props.workspaceMutationId);
  const { src: shown } = useMediaSource(latest, revision, { failed, holdPending: true });
  const pdf = isPdfPreviewFile(props.absolutePath);
  if (failed) return <FilePreviewFailed onRetry={again} />;
  // An encrypted PDF is a button to download it, which needs an address that is still good.
  const src = pdf && latest !== null && isEncryptedEnvironmentUrl(latest) ? latest : shown;
  if (src === null) return <FileSurfaceLoading label="Loading file preview…" />;
  if (pdf) return <BrowserDocumentFrame src={src} title={props.title} pdf onRetry={again} />;
  return (
    <>
      <WorkspaceHtmlScriptsBar allowed={scriptsAllowed} onChange={setScriptsAllowed} />
      <BrowserDocumentFrame
        key={String(scriptsAllowed)}
        src={src}
        title={props.title}
        pdf={false}
        scriptsAllowed={scriptsAllowed}
        onRetry={again}
      />
    </>
  );
}

function FilePreviewFailed(props: { readonly onRetry: () => void }) {
  return <FileSurfaceFailure message="Could not load the preview." onRetry={props.onRetry} />;
}

function WorkspaceHtmlPreview(props: WorkspaceBrowserPreviewProps) {
  const [scriptsAllowed, setScriptsAllowed] = useWorkspaceHtmlScripts(
    props.environmentId,
    props.absolutePath,
  );
  return (
    <WorkspaceHtmlPage
      key={String(scriptsAllowed)}
      {...props}
      scriptsAllowed={scriptsAllowed}
      onScriptsAllowedChange={setScriptsAllowed}
    />
  );
}

/** An HTML page. It loads again only when it or a file it uses changed, so its reader keeps it. */
function WorkspaceHtmlPage({
  scriptsAllowed,
  onScriptsAllowedChange,
  ...props
}: WorkspaceBrowserPreviewProps & {
  readonly scriptsAllowed: boolean;
  readonly onScriptsAllowedChange: (allowed: boolean) => void;
}) {
  const resource = useMemo(() => {
    const asset = workspaceAssetResource({
      kind: "workspace-file",
      threadRef: props.threadRef,
      draft: props.draft,
      workspaceRoot: props.workspaceRoot,
      absolutePath: props.absolutePath,
    });
    return asset._tag === "workspace-file" || asset._tag === "draft-workspace-file"
      ? { ...asset, scriptsAllowed }
      : asset;
  }, [props.threadRef, props.draft, props.workspaceRoot, props.absolutePath, scriptsAllowed]);
  const {
    src: latest,
    revision,
    failed,
    again,
  } = useWorkspaceMedia(props.environmentId, resource, props.workspaceMutationId);
  const { src } = useMediaSource(latest, revision, { failed, holdPending: true });

  if (failed) return <FilePreviewFailed onRetry={again} />;
  if (src === null) return <FileSurfaceLoading label="Loading file preview…" />;
  return (
    <>
      <WorkspaceHtmlScriptsBar allowed={scriptsAllowed} onChange={onScriptsAllowedChange} />
      {isEncryptedEnvironmentUrl(src) ? (
        <FileSurfaceNotice>
          Some files can’t load over an encrypted remote connection.
        </FileSurfaceNotice>
      ) : null}
      <BrowserDocumentFrame
        src={src}
        title={props.title}
        pdf={false}
        scriptsAllowed={scriptsAllowed}
        onRetry={again}
      />
    </>
  );
}

function WorkspaceVideoPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  /** The thread is a draft the server does not know yet. */
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}) {
  const resource = useMemo(
    () =>
      workspaceAssetResource({
        kind: "media-file",
        threadRef: props.threadRef,
        draft: props.draft,
        workspaceRoot: props.workspaceRoot,
        absolutePath: props.absolutePath,
      }),
    [props.threadRef, props.draft, props.workspaceRoot, props.absolutePath],
  );
  const {
    src: latestUrl,
    revision,
    failed,
    refresh,
  } = useWorkspaceMedia(props.environmentId, resource, props.workspaceMutationId);

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
      <MediaVideoPlayer
        src={latestUrl}
        sourceFailed={failed}
        label={props.name}
        revision={revision}
        preload="metadata"
        className="flex h-full min-h-0 w-full max-w-5xl items-center justify-center"
        onRetry={refresh}
        actionsSource={{
          kind: "video",
          name: props.name,
          src: latestUrl,
          reference: mediaFileReference(props.absolutePath, props.workspaceRoot),
          asset: { environmentId: props.environmentId, resource },
        }}
      />
    </div>
  );
}

function WorkspaceAudioPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  /** The thread is a draft the server does not know yet. */
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}) {
  const resource = useMemo(
    () =>
      workspaceAssetResource({
        kind: "media-file",
        threadRef: props.threadRef,
        draft: props.draft,
        workspaceRoot: props.workspaceRoot,
        absolutePath: props.absolutePath,
      }),
    [props.threadRef, props.draft, props.workspaceRoot, props.absolutePath],
  );
  const {
    src: url,
    revision,
    failed,
    refresh,
  } = useWorkspaceMedia(props.environmentId, resource, props.workspaceMutationId);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (failed || (url !== null && failedUrl === url)) {
    return (
      <FileSurfaceFailure
        message="Could not load audio."
        onRetry={() => {
          setFailedUrl(null);
          void refresh().catch(() => undefined);
        }}
      />
    );
  }
  if (url === null) return <FileSurfaceLoading />;
  return (
    <AudioPreview
      src={url}
      revision={revision}
      name={props.name}
      onError={() => setFailedUrl(url)}
    />
  );
}

const createFileEditor: EditorFactory<FileCommentAnnotationGroup, undefined> = (
  editorType,
  options,
  editStateKey,
) => new Editor(editorType, options, editStateKey);

/**
 * The editor takes a file only under another key than the one it was opened with. Edits that were
 * dropped, or put back by an agent, lead to the very contents it was opened with.
 */
function editableFileContents(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
  replaced?: FileContents,
): FileContents {
  const key = `editor:${environmentId}:${projectFileCacheKey(cwd, relativePath, contents)}`;
  return {
    name: relativePath,
    contents,
    cacheKey: key === replaced?.cacheKey ? `${key}:again` : key,
  };
}

function needsWorkerHighlight(workerPool: WorkerPoolManager | undefined, file: FileContents) {
  if (workerPool?.isWorkingPool() !== true) return false;
  if ((file.lang ?? getFiletypeFromFileName(file.name)) === "text") return false;
  let lines = 1;
  for (
    let index = file.contents.indexOf("\n");
    index !== -1;
    index = file.contents.indexOf("\n", index + 1)
  ) {
    lines += 1;
  }
  return lines <= DEFAULT_TOKENIZE_MAX_LENGTH;
}

/**
 * Pierre highlights an active edit session on the main thread, so each version
 * of the file becomes editable only once it has rendered the worker's
 * highlight. A failed worker highlight falls back to main-thread highlighting.
 */
function useEditableAfterHighlight(file: FileContents) {
  const workerPool = useWorkerPool();
  const [highlightedFile, setHighlightedFile] = useState<FileContents | null>(null);
  const needsHighlight = useMemo(() => needsWorkerHighlight(workerPool, file), [file, workerPool]);
  const ready = !needsHighlight || highlightedFile === file;

  useEffect(() => {
    if (ready || workerPool === undefined) return;
    workerPool.primeFileHighlightCache(file).catch(() => setHighlightedFile(file));
  }, [file, ready, workerPool]);

  const onPostRender = useCallback(
    (renderedFile: FileContents | undefined, phase: PostRenderPhase) => {
      if (ready || phase === "unmount" || renderedFile?.cacheKey !== file.cacheKey) return;
      // The pool caches a result just before the instance renders it, so a
      // render that sees the cache has painted highlighted rows.
      if (workerPool?.getFileResultCache(file) !== undefined) setHighlightedFile(file);
    },
    [file, ready, workerPool],
  );
  return { ready, onPostRender };
}

interface EditableFileSurfaceProps {
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  contents: string;
  base: ProjectReadFileResult | null;
  resolvedTheme: "light" | "dark";
  revealRequestId: number;
  wordWrap: boolean;
  onPostRender: FilePostRender;
  onPendingChange: (relativePath: string, pending: boolean) => void;
}

interface FileSelectionOverride {
  revealRequestId: number;
  range: SelectedLineRange | null;
}

function EditableFileSurface({
  environmentId,
  cwd,
  relativePath,
  composerDraftTarget,
  contents,
  base,
  resolvedTheme,
  revealRequestId,
  wordWrap,
  onPostRender,
  onPendingChange,
}: EditableFileSurfaceProps) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const heldComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments,
  );
  const commentKey = fileCommentDraftKey(composerDraftTarget, environmentId, cwd, relativePath);
  const [keptComment] = useState(() => useFileCommentDrafts.getState().byFile[commentKey]);
  const [lineAnnotations, setLineAnnotations] = useState<FileCommentLineAnnotation[]>(() => {
    const held = fileCommentsInMessageBox(heldComments ?? [], relativePath, contents);
    if (!keptComment) return held;
    const { entry } = keptComment;
    const annotation = { lineNumber: entry.endLine, metadata: { entries: [entry] } };
    const before = keptComment.contents ?? contents;
    return [...held, ...fileCommentsAfterReload([annotation], before, contents)];
  });
  const [draftText, setDraftText] = useState(keptComment?.entry.text ?? "");
  // Coming back to an unfinished comment leaves the focus where it is.
  const [begunCommentId, setBegunCommentId] = useState<string | null>(null);
  // A comment lives in the message box. Once it was sent or taken out there it goes here too, or
  // the next letter typed in the file would put it back.
  const isGone = (entry: FileCommentAnnotationEntry) =>
    entry.kind === "comment" && !heldComments?.some((comment) => comment.id === entry.id);
  if (lineAnnotations.some((annotation) => annotation.metadata.entries.some(isGone))) {
    setLineAnnotations(
      lineAnnotations.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => !isGone(entry));
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      }),
    );
  }
  const [selectionOverride, setSelectionOverride] = useState<FileSelectionOverride | null>(null);
  const selectedRange =
    selectionOverride?.revealRequestId === revealRequestId ? selectionOverride.range : null;
  const setSelectedRange = useCallback(
    (range: SelectedLineRange | null) => {
      setSelectionOverride({ revealRequestId, range });
    },
    [revealRequestId],
  );
  const surfaceRef = useRef<HTMLDivElement>(null);
  const fileLabel = usePrivacyLabel()("File", relativePath, relativePath);
  // Pierre names its editable textbox from the file. Swapping the file just to rename
  // that control would also replace the unsaved document and its undo history.
  const labelEditor = useCallback(() => {
    const editor = surfaceRef.current
      ?.querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"]');
    if (editor) editor.ariaLabel = fileLabel;
  }, [fileLabel]);
  useLayoutEffect(labelEditor, [labelEditor]);
  const selectionFrameRef = useRef<number | null>(null);
  const saveCoordinator = useFileSaveCoordinator({
    environmentId,
    cwd,
    relativePath,
    onPendingChange,
  });
  // The editor owns the draft, so its own edits echoing back through the file
  // query keep the file identity. Only a change from elsewhere replaces it.
  const [externalFile, setExternalFile] = useState(() =>
    editableFileContents(environmentId, cwd, relativePath, contents),
  );
  const [editedContents, setEditedContents] = useState<string | null>(null);
  const editorContents = editedContents ?? externalFile.contents;
  // While someone is at work in the editor, a change from elsewhere goes in as an edit. A new file
  // would take the caret away, and what they type next would land in the chat's message box.
  const [editorFocused, setEditorFocused] = useState(false);
  // The editor is taken apart while the chat is kept behind another one. The next editor opens
  // `externalFile`, which has to be what was typed by then: it would save the older text over it.
  const [editorGone, setEditorGone] = useState(false);
  if (editorGone) {
    setEditorGone(false);
    if (editedContents !== null) {
      setExternalFile(
        editableFileContents(environmentId, cwd, relativePath, editedContents, externalFile),
      );
      setEditedContents(null);
    }
  }
  if (contents !== editorContents && !editorFocused) {
    setExternalFile(editableFileContents(environmentId, cwd, relativePath, contents, externalFile));
    setEditedContents(null);
    setLineAnnotations(fileCommentsAfterReload(lineAnnotations, editorContents, contents));
  }
  const { ready: editable, onPostRender: onEditablePostRender } =
    useEditableAfterHighlight(externalFile);
  // Give new editor mounts the right accessible name on their first frame.
  const displayedFile = useMemo(
    () =>
      fileLabel === relativePath
        ? externalFile
        : {
            ...externalFile,
            name: fileLabel,
            lang: externalFile.lang ?? getFiletypeFromFileName(relativePath),
          },
    [externalFile, fileLabel, relativePath],
  );
  const editorRef = useRef<Editor<"file", FileCommentAnnotationGroup, undefined> | null>(null);
  const historyKey = JSON.stringify([environmentId, cwd, relativePath]);
  const editorOptions = useMemo<EditorOptions<"file", FileCommentAnnotationGroup, undefined>>(
    () => ({
      onAttach: (editor) => {
        editorRef.current = editor;
        const document = editor.getEditState()?.document;
        if (document) resumeEditHistory(historyKey, document);
        if (takeNewFile(environmentId, cwd, relativePath)) editor.focus({ lineNumber: 1 });
      },
      onComplete: ({ editor }) => {
        const document = editor.getEditState()?.document;
        if (document) keepEditHistory(historyKey, document);
        editorRef.current = null;
        setEditorFocused(false);
        setEditorGone(true);
      },
      onFocus: () => setEditorFocused(true),
      onBlur: () => {
        // Another app's window in front leaves the caret here.
        if (!surfaceRef.current?.contains(document.activeElement)) setEditorFocused(false);
      },
    }),
    [cwd, environmentId, historyKey, relativePath],
  );

  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (contents === editorContents || !editor) return;
    const text = editor.getText();
    if (text === contents) return;
    editor.applyEdits([editBetween(text, contents)]);
    // Undoing this would save the earlier contents over an agent's change.
    editor.getEditState()?.document?.clearHistory();
  }, [contents, editorContents]);

  // Mirrors the draft out to the save queue, the optimistic file query and the
  // composer's review comments.
  const handleEditChange = useCallback(
    ({
      file,
      editor,
      lineAnnotations: nextLineAnnotations,
    }: EditorChangeEvent<"file", FileCommentAnnotationGroup, undefined>) => {
      if (editedContents === null && file.contents === externalFile.contents) {
        // A file reloaded from disk arrives as an undoable edit. Undoing it would save the
        // earlier contents over an agent's change, so the reloaded file starts a new history.
        editor.getEditState()?.document?.clearHistory();
      }
      // Adopting an external change reports it as an edit; it is already on disk.
      if (file.contents === getProjectFileContents(environmentId, cwd, relativePath)) {
        setEditedContents(file.contents === externalFile.contents ? null : file.contents);
        setLineAnnotations((current) =>
          fileCommentsAfterReload(current, editorContents, file.contents),
        );
        return;
      }
      setEditedContents(file.contents);
      setProjectFileQueryData(environmentId, cwd, relativePath, file.contents, base);
      saveCoordinator.change(file.contents);
      if (!nextLineAnnotations) return;
      const remapped = remapFileCommentAnnotations(nextLineAnnotations);
      // The editor hands back the array it was given until an edit moves an annotation.
      setLineAnnotations((current) => (current === nextLineAnnotations ? current : remapped));
      for (const annotation of remapped) {
        for (const entry of annotation.metadata.entries) {
          if (entry.kind !== "comment") continue;
          addReviewComment(
            composerDraftTarget,
            buildFileReviewComment({
              id: entry.id,
              filePath: relativePath,
              startLine: entry.startLine,
              endLine: entry.endLine,
              text: entry.text,
              contents: file.contents,
            }),
          );
        }
      }
    },
    [
      addReviewComment,
      base,
      composerDraftTarget,
      cwd,
      editedContents,
      editorContents,
      environmentId,
      externalFile,
      relativePath,
      saveCoordinator,
    ],
  );

  const removeAnnotationEntry = useCallback(
    (entryId: string) => {
      setSelectedRange(null);
      removeReviewComment(composerDraftTarget, entryId);
      setLineAnnotations((current) => {
        return current.flatMap((annotation) => {
          const entries = annotation.metadata.entries.filter((entry) => entry.id !== entryId);
          return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
        });
      });
    },
    [composerDraftTarget, removeReviewComment, setSelectedRange],
  );

  const submitAnnotationEntry = useCallback(
    (entryId: string, text: string) => {
      setSelectedRange(null);
      const entry = lineAnnotations
        .flatMap((annotation) => annotation.metadata.entries)
        .find((candidate) => candidate.id === entryId);
      if (entry) {
        addReviewComment(
          composerDraftTarget,
          buildFileReviewComment({
            id: entry.id,
            filePath: relativePath,
            startLine: entry.startLine,
            endLine: entry.endLine,
            text,
            contents,
          }),
        );
      }
      setLineAnnotations((current) =>
        current.map((annotation) => ({
          ...annotation,
          metadata: {
            entries: annotation.metadata.entries.map((annotationEntry) =>
              annotationEntry.id === entryId
                ? { ...annotationEntry, kind: "comment", text }
                : annotationEntry,
            ),
          },
        })),
      );
    },
    [
      addReviewComment,
      composerDraftTarget,
      contents,
      lineAnnotations,
      relativePath,
      setSelectedRange,
    ],
  );

  const beginComment = useCallback((range: SelectedLineRange) => {
    editorRef.current?.setSelections([]);
    editorRef.current?.blur();
    const { startLine, endLine } = normalizeFileCommentRange(range);
    const id = nextFileCommentId();
    setBegunCommentId(id);
    const draftEntry: FileCommentAnnotationEntry = {
      id,
      kind: "draft",
      startLine,
      endLine,
      text: "",
    };
    setDraftText("");
    setLineAnnotations((current) => {
      const withoutDraft = current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => entry.kind !== "draft");
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      });
      const existingIndex = withoutDraft.findIndex(
        (annotation) => annotation.lineNumber === endLine,
      );
      if (existingIndex < 0) {
        return [
          ...withoutDraft,
          {
            lineNumber: endLine,
            metadata: { entries: [draftEntry] },
          },
        ];
      }
      return withoutDraft.map((annotation, index) =>
        index === existingIndex
          ? {
              ...annotation,
              metadata: { entries: [...annotation.metadata.entries, draftEntry] },
            }
          : annotation,
      );
    });
  }, []);
  const unfinishedComment = lineAnnotations
    .flatMap((annotation) => annotation.metadata.entries)
    .find((entry) => entry.kind === "draft");
  const hasOpenCommentForm = unfinishedComment !== undefined;
  const keptCommentRef = useRef<{ key: string; id: string }>(undefined);
  useEffect(() => {
    const { setDraft, finishDraft } = useFileCommentDrafts.getState();
    const before = keptCommentRef.current;
    // Only the one written here. Another window may have begun one on this file.
    if (before && (before.key !== commentKey || before.id !== unfinishedComment?.id))
      finishDraft(before.key, before.id);
    keptCommentRef.current = unfinishedComment && { key: commentKey, id: unfinishedComment.id };
    if (unfinishedComment)
      setDraft(commentKey, {
        entry: { ...unfinishedComment, text: draftText },
        contents: editorContents,
      });
  }, [commentKey, draftText, editorContents, unfinishedComment]);
  useEffect(() => {
    const root = surfaceRef.current;
    if (!root) return;
    return installFileEditorDismissal({
      root,
      editor: { setSelections: (selections) => editorRef.current?.setSelections(selections) },
      isBlocked: () => hasOpenCommentForm,
      onDismiss: () => setSelectedRange(null),
    });
  }, [hasOpenCommentForm, setSelectedRange]);
  const handleLineSelectionEnd = useCallback(
    (range: SelectedLineRange | null) => {
      setSelectedRange(range);
      if (range) {
        beginComment(range);
      }
    },
    [beginComment, setSelectedRange],
  );

  const handlePostRender = useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      onPostRender(fileContainer, instance, phase);
      onEditablePostRender(instance.file, phase);
      if (phase !== "unmount") labelEditor();

      if (selectionFrameRef.current !== null) {
        cancelAnimationFrame(selectionFrameRef.current);
        selectionFrameRef.current = null;
      }
      if (phase === "unmount") return;

      selectionFrameRef.current = requestAnimationFrame(() => {
        selectionFrameRef.current = null;
        if (!fileContainer.isConnected) return;
        instance.setSelectedLines(selectedRange, { notify: false });
      });
    },
    [onEditablePostRender, onPostRender, selectedRange, labelEditor],
  );

  return (
    <EditProvider createEditor={createFileEditor}>
      <div ref={surfaceRef} className="flex min-h-0 flex-1 bg-code">
        <Virtualizer
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{
            overscrollSize: 600,
            intersectionObserverMargin: 1200,
          }}
        >
          <File<FileCommentAnnotationGroup>
            file={displayedFile}
            edit={editable}
            editorOptions={editorOptions}
            onEditChange={handleEditChange}
            options={{
              disableFileHeader: true,
              enableGutterUtility: !hasOpenCommentForm,
              enableLineSelection: !hasOpenCommentForm,
              onGutterUtilityClick: setSelectedRange,
              onLineSelectionChange: setSelectedRange,
              onLineSelectionEnd: handleLineSelectionEnd,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: resolveDiffThemeName(resolvedTheme),
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
              onPostRender: handlePostRender,
            }}
            selectedLines={selectedRange}
            lineAnnotations={lineAnnotations}
            renderAnnotation={(annotation) => (
              <div className="py-1">
                {annotation.metadata.entries.map((entry) => (
                  <DiffCommentAnnotation
                    key={entry.id}
                    kind={entry.kind}
                    rangeLabel={formatFileCommentRange(entry.startLine, entry.endLine)}
                    text={entry.kind === "draft" ? draftText : entry.text}
                    focusOnMount={entry.id === begunCommentId}
                    onTextChange={setDraftText}
                    onCancel={() => removeAnnotationEntry(entry.id)}
                    onComment={(text) => submitAnnotationEntry(entry.id, text)}
                    onDelete={() => removeAnnotationEntry(entry.id)}
                  />
                ))}
              </div>
            )}
            className="min-h-full"
          />
        </Virtualizer>
      </div>
    </EditProvider>
  );
}

/** By file, the last link whose heading was shown. Coming back later keeps the reader's place. */
const shownHeadings = new Map<string, number>();

function RenderedMarkdownSurface({
  environmentId,
  cwd,
  relativePath,
  contents,
  base,
  threadRef,
  readOnly,
  placeKey,
  revealHeading,
  revealRequestId,
  filesChanged,
  onPendingChange,
}: Omit<
  EditableFileSurfaceProps,
  "resolvedTheme" | "composerDraftTarget" | "revealLine" | "wordWrap" | "onPostRender"
> & {
  threadRef: ScopedThreadRef;
  readOnly: boolean;
  placeKey: string;
  revealHeading: string | undefined;
  filesChanged: string | null;
}) {
  const keptScrollTop = useKeptScrollTop(placeKey);
  const documentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (revealHeading === undefined || shownHeadings.get(placeKey) === revealRequestId) return;
    shownHeadings.set(placeKey, revealRequestId);
    findMarkdownHeading(documentRef.current!, revealHeading)?.scrollIntoView({ block: "start" });
  }, [placeKey, revealHeading, revealRequestId]);
  const saveCoordinator = useFileSaveCoordinator({
    environmentId,
    cwd,
    relativePath,
    onPendingChange,
  });

  return (
    <ScrollArea ref={keptScrollTop} className="min-h-0 flex-1">
      <div ref={documentRef}>
        <FileMarkdownPreview
          text={contents}
          cwd={cwd}
          relativePath={relativePath}
          threadRef={threadRef}
          filesChanged={filesChanged}
          onTaskListChange={
            readOnly
              ? undefined
              : ({ markerOffset, checked }) => {
                  const currentContents =
                    getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
                    contents;
                  const nextContents = setMarkdownTaskChecked(
                    currentContents,
                    markerOffset,
                    checked,
                  );
                  if (nextContents === currentContents) return;
                  setProjectFileQueryData(environmentId, cwd, relativePath, nextContents, base);
                  saveCoordinator.change(nextContents);
                }
          }
        />
      </div>
    </ScrollArea>
  );
}

function renderedToggleLabel(
  mode: "markdown" | "html" | "table" | "notebook",
  rendered: boolean,
): string {
  if (mode === "markdown") return rendered ? "Show markdown source" : "Show rendered markdown";
  if (mode === "table") return rendered ? "Show source" : "Show table";
  if (mode === "notebook") return rendered ? "Show source" : "Show notebook";
  return rendered ? "Show HTML source" : "Show rendered page";
}

/** Text in another encoding is shown, but saving it here would rewrite its special characters. */
function fileEncodingNotice(encoding: string): string {
  const why =
    encoding === "UTF-16"
      ? "This file is saved as UTF-16, not UTF-8."
      : encoding === "damaged UTF-8"
        ? "Some characters in this file are damaged and show as \uFFFD."
        : `This file is not saved as UTF-8. It is shown as ${encoding}, so some letters may be wrong.`;
  return `${why} You can read and copy it here, but not change it.`;
}

/** Why the contents on screen stay although the file could not be read again. */
function keptFileNotice(error: ProjectReadFileError): string {
  return error.failure === "operation_failed" && error.operation === "realpath-target"
    ? "This file was deleted or moved. What you see here is no longer on disk."
    : `${filePreviewReadErrorMessage(error)} What you see here may be out of date.`;
}

function initialExplorerOpen(): boolean {
  try {
    return getLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, Schema.Boolean) ?? true;
  } catch (error) {
    console.error(error);
    return true;
  }
}

function CopyFileContentsAction({
  environmentId,
  cwd,
  path,
  contents,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  path: string;
  contents: string;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: path,
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not copy file",
          description: error.message,
        }),
      ),
  });
  return (
    <FileSurfaceAction
      label={isCopied ? "Copied" : "Copy contents"}
      onPress={() => {
        const draft = getOptimisticProjectFileQueryData(environmentId, cwd, path);
        copyToClipboard(draft?.contents ?? contents, undefined);
      }}
    >
      <MorphIcon className="size-3.5" icon={isCopied ? Check : Copy} />
    </FileSurfaceAction>
  );
}

export default function FilePreviewPanel({
  diffForFile,
  environmentId,
  cwd,
  projectName,
  relativePath: requestedPath,
  attachment,
  threadRef,
  composerDraftTarget,
  keybindings,
  availableEditors,
  revealLine,
  revealHeading,
  revealRequestId,
  onOpenFile,
  onPendingChange,
  selectedFilePending,
  workspaceMutationId,
  fileChange,
}: FilePreviewPanelProps) {
  const relativePath =
    attachment === undefined ? resolveFilePreviewPath(requestedPath, cwd) : requestedPath;
  // A draft's composer target is its draft id; a thread the server knows is a ref.
  const privateLabel = usePrivacyLabel();
  const draft = typeof composerDraftTarget === "string";
  const resolvedTheme = useResolvedTheme();
  const wordWrap = useClientSettings((settings) => settings.wordWrap);
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const remoteOpenState = useRemoteOpenState(environmentId);
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const previewAvailable = usePreviewAvailable(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const [imageRefresh, setImageRefresh] = useState(0);
  const isVideo = relativePath !== null && isWorkspaceVideoPreviewPath(relativePath);
  const isAudio = relativePath !== null && !isVideo && isWorkspaceAudioPreviewPath(relativePath);
  const isImage = relativePath !== null && !isVideo && isWorkspaceImagePreviewPath(relativePath);
  const isMedia = isImage || isVideo || isAudio;
  // PDFs have no text to show; HTML has, and can toggle between page and source.
  const isPdf = relativePath !== null && isPdfPreviewFile(relativePath);
  const isHtml = relativePath !== null && !isPdf && isBrowserPreviewFile(relativePath);
  // A file outside the workspace (an absolute path) is shown, never edited.
  const isHostFile =
    attachment !== undefined || (relativePath !== null && isAbsolutePath(relativePath));
  const fileAccess = useFilesystemReadAccess(environmentId);
  const { canReadFiles } = fileAccess;
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  // Media and PDFs render from their absolute path, so their contents are never
  // shown. The read still runs: a folder named `assets.png` is only knowable as a
  // folder from the read failure, and the server stats before reading, so a folder
  // costs an open and a stat and returns no body.
  const file = useProjectFileQuery(
    environmentId,
    cwd,
    relativePath,
    attachment === undefined && relativePath !== null,
  );
  // Saving part of a long file would drop the rest of it, and saving a file kept in another
  // encoding would rewrite every special character in it.
  const readOnlyText =
    isHostFile ||
    !canWriteFiles ||
    file.data?.truncated === true ||
    file.data?.encoding !== undefined;
  const attemptedPath = file.readError?.resolvedPath ?? file.readError?.operationPath;
  // A chat link cannot tell a folder from a file, so a folder arrives here as
  // a file surface and the read fails. Keep the breadcrumbs, drop the preview
  // pane, and let the tree fill the surface with the folder revealed. Mutation
  // refresh stays on so the surface notices if the path becomes a file. A host
  // path cannot be revealed in the workspace tree, so it keeps the read error.
  const isDirectory = file.isNotFile && !isHostFile;
  // Everything preview-related keys off previewPath; a folder has no preview.
  const previewPath = isDirectory ? null : relativePath;
  const [explorerOpen, setExplorerOpen] = useState(initialExplorerOpen);
  const showExplorer = shouldShowFileExplorer({
    relativePath: previewPath,
    explorerOpen,
    attachmentOpen: attachment !== undefined,
  });
  // Reading markdown rendered is a preference, not a property of one file. Keeping
  // it on the panel meant a thread switch dropped it and forced source back.
  const [renderMarkdownPreferred, setRenderMarkdownPreferred] = useLocalStorage(
    RENDER_MARKDOWN_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const [renderBrowserFilePreferred, setRenderBrowserFilePreferred] = useLocalStorage(
    RENDER_BROWSER_FILE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const [renderTablePreferred, setRenderTablePreferred] = useLocalStorage(
    RENDER_TABLE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const [renderNotebookPreferred, setRenderNotebookPreferred] = useLocalStorage(
    RENDER_NOTEBOOK_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  // Paired with the path on purpose: each file surface counts its reveals from
  // one, so a bare id would let a dismissed reveal on one file swallow the first
  // reveal on the next.
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(
    null,
  );
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const isMarkdown = previewPath ? isMarkdownPreviewFile(previewPath) : false;
  const tableDelimiter =
    previewPath && attachment === undefined ? filePreviewDelimiter({ name: previewPath }) : null;
  const isNotebook =
    previewPath !== null && attachment === undefined && isNotebookFile(previewPath);
  // A reveal still wins over the preference: the line only exists in the source.
  const revealHandled =
    revealLine === null ||
    (handledReveal?.path === relativePath && handledReveal.requestId === revealRequestId);
  const renderMarkdown = isMarkdown && renderMarkdownPreferred && revealHandled;
  const renderBrowserFile = isPdf || (isHtml && renderBrowserFilePreferred && revealHandled);
  const renderTable = tableDelimiter !== null && renderTablePreferred && revealHandled;
  const renderNotebook = isNotebook && renderNotebookPreferred && revealHandled;
  const renderedMode = isMarkdown
    ? ("markdown" as const)
    : tableDelimiter
      ? ("table" as const)
      : isNotebook
        ? ("notebook" as const)
        : isHtml
          ? ("html" as const)
          : null;
  // A failed read can retain the previous text even after the file became binary.
  const isBinary = file.readError?.failure === "binary_file";
  const canPreviewText = !isBinary && !isMedia && !isPdf;
  const canToggleRendered =
    previewPath !== null && attachment === undefined && renderedMode !== null && !isBinary;
  const updateClientSettings = useUpdateClientSettings();
  // Word wrap only reaches the text bodies. Media previews, rendered Markdown documents,
  // tables and browser frames all lay themselves out, so the toggle stays hidden rather than inert.
  const showsRawText =
    previewPath !== null &&
    file.data !== null &&
    canPreviewText &&
    !(isMarkdown && renderMarkdown) &&
    !(tableDelimiter && renderTable) &&
    !renderNotebook &&
    !renderBrowserFile;
  const rendered = isMarkdown
    ? renderMarkdown
    : tableDelimiter
      ? renderTable
      : isNotebook
        ? renderNotebook
        : renderBrowserFile;
  const setRenderedPreferred = isMarkdown
    ? setRenderMarkdownPreferred
    : tableDelimiter
      ? setRenderTablePreferred
      : isNotebook
        ? setRenderNotebookPreferred
        : setRenderBrowserFilePreferred;
  const copyableContents = copyableFilePreviewContents(file.data, canPreviewText);
  const encrypted =
    environmentHttpBaseUrl !== null && isEncryptedEnvironmentUrl(environmentHttpBaseUrl);
  const absolutePath =
    relativePath && attachment === undefined ? resolvePathLinkTarget(relativePath, cwd) : null;
  // Only a file that is there: its contents came, or are nothing to read as text.
  const linkedFile = useSaveLinkedFile(
    threadRef,
    previewPath !== null && (isBinary || file.data !== null) ? absolutePath : null,
  );
  const noPreviewBinary = isBinary && !isMedia && !renderBrowserFile;
  // Then the button stands in the place of the preview, and not in the bar as well.
  const saveInstead = linkedFile !== null && noPreviewBinary;
  // Saving covers it where the computer knows how.
  const openAsDownload =
    encrypted &&
    linkedFile === null &&
    previewPath !== null &&
    opensAsEncryptedDownload(previewPath);
  const canOpenInBrowser =
    previewPath !== null &&
    attachment === undefined &&
    !isVideo &&
    (openAsDownload ||
      (!encrypted && canOperatePreview && previewAvailable && isBrowserPreviewFile(previewPath)));
  const placeKey = JSON.stringify([environmentId, threadRef.threadId, cwd, relativePath]);
  // Shown as source, a heading is a line like any other.
  const contents = file.data?.contents;
  const outsidePreview = useMemo(
    () =>
      file.data?.truncated && revealLine !== null && revealLine > fileLineCount(file.data.contents),
    [file.data, revealLine],
  );
  const headingLine = useMemo(
    () =>
      revealHeading === undefined || contents === undefined
        ? null
        : markdownHeadingLine(contents, revealHeading),
    [contents, revealHeading],
  );
  const onFilePostRender = useFileLineReveal(
    relativePath,
    placeKey,
    outsidePreview ? null : (revealLine ?? headingLine),
    revealRequestId,
  );
  // Media and PDFs never show their contents, so re-reading them on every
  // workspace mutation is waste. A folder named like one still re-reads, so
  // it notices when the path becomes a file.
  const rereads =
    attachment === undefined &&
    relativePath !== null &&
    (isDirectory || (!isMedia && !isPdf)) &&
    !selectedFilePending;
  useOpenFileReread({
    // A link can get here before the program creating the file has written it.
    enabled:
      rereads &&
      (file.data !== null || isBinary || file.readError?.operation === "realpath-target"),
    busy: file.isPending,
    byteLength: isBinary ? null : (file.data?.byteLength ?? 0),
    refresh: file.refresh,
  });
  useWorkspaceMutationRefresh({
    enabled: rereads,
    firstLoad: file.data === null && file.isPending,
    mutationId:
      fileChange === null ? workspaceMutationId : JSON.stringify([workspaceMutationId, fileChange]),
    refresh: file.refresh,
    resourceKey: `file:${environmentId}:${cwd}:${relativePath ?? ""}`,
  });

  useEffect(() => {
    if (!canReadFiles || !relativePath || attachment) return;
    const trail = breadcrumbRef.current;
    const viewport = trail?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!trail || !viewport) return;
    // The file actions arrive after the read and can push the filename out of view. The trail
    // itself is there only once the computer has said that its files may be read.
    const showName = () => {
      viewport.scrollLeft = viewport.scrollWidth - viewport.clientWidth;
    };
    showName();
    return observeResize(trail, showName);
  }, [relativePath, attachment, canReadFiles]);

  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      try {
        setLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, next, Schema.Boolean);
      } catch (error) {
        console.error(error);
      }
      return next;
    });
  };

  const handleOpenInBrowser = useCallback(() => {
    if (
      !canReadFiles ||
      (!canOperatePreview && !openAsDownload) ||
      !absolutePath ||
      !environmentHttpBaseUrl
    )
      return;
    void (async () => {
      const result = await openFileInPreview({
        threadRef,
        filePath: absolutePath,
        workspaceRoot: cwd,
        httpBaseUrl: environmentHttpBaseUrl,
        createAssetUrl,
        openPreview,
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not open file in browser",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    })();
  }, [
    absolutePath,
    canReadFiles,
    canOperatePreview,
    createAssetUrl,
    cwd,
    environmentHttpBaseUrl,
    openAsDownload,
    openPreview,
    threadRef,
  ]);

  if (attachment === undefined && !canReadFiles) {
    if (fileAccess.isPending) {
      return <FileSurfaceLoading label="Checking file access…" />;
    }
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-muted-foreground">
        {fileAccess.error ?? "This connection cannot read host files."}
      </div>
    );
  }

  const sourceView =
    relativePath === null || file.data === null ? null : readOnlyText ? (
      <SourceFilePreview
        name={relativePath}
        text={file.data.contents}
        cacheKey={projectFileCacheKey(cwd, relativePath, file.data.contents)}
        onPostRender={onFilePostRender}
      />
    ) : (
      <DiffWorkerPoolProvider>
        <EditableFileSurface
          key={relativePath}
          environmentId={environmentId}
          cwd={cwd}
          relativePath={relativePath}
          composerDraftTarget={composerDraftTarget}
          contents={file.data.contents}
          base={file.base}
          resolvedTheme={resolvedTheme}
          revealRequestId={revealRequestId}
          wordWrap={wordWrap}
          onPostRender={onFilePostRender}
          onPendingChange={onPendingChange}
        />
      </DiffWorkerPoolProvider>
    );

  return (
    <div className="@container/file-pane flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {relativePath && attachment === undefined ? (
        <div className={cn(FILE_SURFACE_SUBHEADER_CLASS, "gap-1 px-2")} data-surface-subheader>
          <ScrollArea
            radius="none"
            ref={breadcrumbRef}
            hideScrollbars
            scrollFade
            className="@container/crumbs min-w-0 flex-1"
            data-file-breadcrumbs
          >
            <div className="flex h-full w-max min-w-full items-center text-xs">
              <FileBreadcrumbs
                dragProps={absolutePath ? fileDragProps({ ...threadRef, absolutePath }) : undefined}
                cwd={cwd}
                environmentId={environmentId}
                onOpenFile={onOpenFile}
                projectName={projectName}
                relativePath={relativePath}
                isDirectory={isDirectory}
                workspaceMutationId={workspaceMutationId}
              />
            </div>
          </ScrollArea>
          {absolutePath &&
          (environmentId === primaryEnvironmentId || remoteOpenState.mode !== "local-exec") ? (
            <OpenInPicker
              environmentId={environmentId}
              keybindings={keybindings}
              availableEditors={availableEditors}
              openInCwd={absolutePath}
              isFile={!isDirectory}
              compact
            />
          ) : null}
          {canToggleRendered && renderedMode ? (
            <FileSurfaceAction
              label={renderedToggleLabel(renderedMode, rendered)}
              pressed={rendered}
              onPress={() => {
                const pressed = !rendered;
                setRenderedPreferred(pressed);
                setHandledReveal(
                  pressed && relativePath !== null
                    ? { path: relativePath, requestId: revealRequestId }
                    : null,
                );
              }}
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
          {previewPath !== null && copyableContents !== null ? (
            <CopyFileContentsAction
              key={JSON.stringify([environmentId, cwd, previewPath])}
              environmentId={environmentId}
              cwd={cwd}
              path={previewPath}
              contents={copyableContents}
            />
          ) : null}
          {linkedFile && !saveInstead ? (
            <FileSurfaceAction
              label={linkedFile.saving ? "Saving file…" : "Save file"}
              disabled={linkedFile.saving}
              onPress={linkedFile.save}
            >
              <DownloadIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {canOpenInBrowser ? (
            <FileSurfaceAction
              label={openAsDownload ? "Download file" : "Open file in preview browser"}
              onPress={handleOpenInBrowser}
            >
              {openAsDownload ? (
                <DownloadIcon className="size-3.5" />
              ) : (
                <Globe2 className="size-3.5" />
              )}
            </FileSurfaceAction>
          ) : null}
          {!isHostFile && previewPath !== null ? (
            <FileSurfaceAction
              label={explorerOpen ? "Hide file explorer" : "Show file explorer"}
              pressed={explorerOpen}
              onPress={toggleExplorer}
            >
              <FolderTree className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
        </div>
      ) : previewPath === null && showExplorer ? (
        // Where the file's path and actions will stand, so that opening one does not move the tree.
        <div className={cn(FILE_SURFACE_SUBHEADER_CLASS, "px-2 text-xs")} data-surface-subheader>
          <span className="truncate px-0.5 text-muted-foreground">{projectName}</span>
        </div>
      ) : null}
      {relativePath && !attachment && !isHostFile && !canWriteFiles && !fileAccess.isPending ? (
        <div className="shrink-0 border-b border-border/60 bg-muted/30 px-3 py-1.5 text-2xs text-muted-foreground">
          Read-only connection. Unsaved edits are kept until write access returns.
        </div>
      ) : null}
      {previewPath &&
      attachment === undefined &&
      canPreviewText &&
      !renderBrowserFile &&
      file.data?.truncated ? (
        <div className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground">
          {outsidePreview &&
            revealLine !== null &&
            `Line ${revealLine.toLocaleString()} is beyond this preview. `}
          Preview limited to the first 1 MB of a {file.data.byteLength.toLocaleString()} byte file.
        </div>
      ) : null}
      {previewPath && canPreviewText && !renderBrowserFile && file.data?.encoding ? (
        <FileSurfaceNotice>{fileEncodingNotice(file.data.encoding)}</FileSurfaceNotice>
      ) : null}
      {previewPath && file.data !== null && file.readError !== null && !noPreviewBinary ? (
        <div
          role="status"
          className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground"
        >
          {keptFileNotice(file.readError)}
        </div>
      ) : null}
      <div className="relative flex min-h-0 flex-1 overflow-hidden @max-[40rem]/file-pane:flex-col">
        <div
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            previewPath ? "flex" : "hidden",
          )}
        >
          {isDirectory ? null : relativePath && attachment ? (
            <AttachmentFilePreview
              key={`${environmentId}:${attachment.id}`}
              name={attachment.name}
              mimeType={attachment.mimeType}
              sizeBytes={attachment.sizeBytes}
              asset={{ environmentId, attachmentId: attachment.id }}
              htmlRender={attachment.htmlRender === true}
              threadRef={threadRef}
            />
          ) : relativePath && isVideo && absolutePath ? (
            <WorkspaceVideoPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={privateLabel("File", relativePath, relativePath)}
              workspaceMutationId={workspaceMutationId}
            />
          ) : relativePath && isAudio && absolutePath ? (
            <WorkspaceAudioPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={privateLabel("File", relativePath, relativePath)}
              workspaceMutationId={workspaceMutationId}
            />
          ) : relativePath && isImage && absolutePath ? (
            <WorkspaceImagePreview
              key={JSON.stringify([environmentId, threadRef.threadId, draft, absolutePath])}
              refreshRevision={imageRefresh}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              alt={privateLabel("File", relativePath, relativePath)}
              workspaceMutationId={workspaceMutationId}
            />
          ) : relativePath && renderBrowserFile && absolutePath ? (
            <WorkspaceBrowserPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              title={privateLabel("File", relativePath, relativePath)}
              workspaceMutationId={workspaceMutationId}
            />
          ) : relativePath && noPreviewBinary ? (
            <FileSurfaceNoPreview
              name={privateLabel("File", relativePath, relativePath)}
              detail={
                linkedFile
                  ? undefined
                  : noPreviewText(relativePath).detail.replace(/^Save it to open/, "Open it")
              }
            >
              {linkedFile !== null || (absolutePath !== null && copiesFiles()) ? (
                <div className="flex flex-wrap justify-center gap-2">
                  {linkedFile ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={linkedFile.saving}
                      onClick={linkedFile.save}
                    >
                      <DownloadIcon />
                      {linkedFile.saving ? "Saving…" : "Save file"}
                    </Button>
                  ) : null}
                  {absolutePath !== null && copiesFiles() ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void copyLinkedFile({ ...threadRef, absolutePath })}
                    >
                      <CopyIcon />
                      Copy file
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </FileSurfaceNoPreview>
          ) : relativePath && file.error && file.data === null ? (
            <div
              role="alert"
              className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-auto"
            >
              <div className="my-auto flex shrink-0 flex-col gap-3 px-6 py-6 text-center text-xs leading-relaxed">
                <p className="text-destructive">
                  {file.readError ? filePreviewReadErrorMessage(file.readError) : file.error}
                </p>
                {attemptedPath ? (
                  <p className="text-muted-foreground">
                    Attempted path
                    <code className="block break-all font-mono text-foreground select-all">
                      {privateLabel("File", relativePath, attemptedPath)}
                    </code>
                  </p>
                ) : null}
                {!isHostFile ? (
                  <p className="text-muted-foreground">
                    Workspace folder:{" "}
                    <code className="break-all font-mono select-all">
                      {privateLabel(
                        "Folder",
                        file.readError?.cwd ?? cwd,
                        file.readError?.cwd ?? cwd,
                      )}
                    </code>
                    . Check the link's path or locate the file in Files.
                  </p>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="self-center"
                  onClick={file.refresh}
                >
                  Try again
                </Button>
              </div>
            </div>
          ) : relativePath && file.data === null ? (
            <FileSurfaceLoading />
          ) : relativePath && file.data ? (
            isMarkdown && renderMarkdown ? (
              // Markdown reconciles in place across text updates, so a file
              // switch needs a new key or the previous file's disclosure and
              // wrap state carries into the next document.
              <RenderedMarkdownSurface
                key={relativePath}
                environmentId={environmentId}
                cwd={cwd}
                relativePath={relativePath}
                threadRef={threadRef}
                contents={file.data.contents}
                base={file.base}
                readOnly={readOnlyText}
                placeKey={placeKey}
                revealHeading={revealHeading}
                revealRequestId={revealRequestId}
                filesChanged={
                  fileChange === null && imageRefresh === 0
                    ? workspaceMutationId
                    : JSON.stringify([workspaceMutationId, fileChange, imageRefresh])
                }
                onPendingChange={onPendingChange}
              />
            ) : tableDelimiter && renderTable ? (
              <DelimitedTablePreview
                key={relativePath}
                name={privateLabel("File", relativePath, relativePath)}
                text={file.data.contents}
                delimiter={tableDelimiter}
                placeKey={placeKey}
              />
            ) : renderNotebook ? (
              <NotebookPreview
                key={relativePath}
                name={privateLabel("File", relativePath, relativePath)}
                text={file.data.contents}
                placeKey={placeKey}
                cwd={cwd}
                imageBaseDir={resolveFileMarkdownBaseDir(relativePath, cwd)}
                threadRef={threadRef}
                source={sourceView}
              />
            ) : (
              sourceView
            )
          ) : null}
        </div>
        {showExplorer ? (
          <aside
            className={cn(
              "flex min-h-0 shrink-0 bg-background",
              previewPath
                ? // In a narrow panel the first file opens below the tree, so the tree's rows stay
                  // under the pointer that opened it.
                  "border-border/60 @max-[40rem]/file-pane:order-first @max-[40rem]/file-pane:h-[min(13rem,32%)] @max-[40rem]/file-pane:border-b @min-[40rem]/file-pane:w-[min(20rem,36%)] @min-[40rem]/file-pane:border-l"
                : "min-w-0 flex-1",
            )}
          >
            <FileBrowserPanel
              diffForFile={diffForFile}
              key={`${environmentId}:${cwd}`}
              environmentId={environmentId}
              threadId={threadRef.threadId}
              cwd={cwd}
              projectName={projectName}
              selectedPath={relativePath}
              selectedPathRevealId={revealRequestId}
              onOpenFile={onOpenFile}
              workspaceMutationId={workspaceMutationId}
              {...(previewPath && isImage && !attachment
                ? { onRefreshSelectedFile: () => setImageRefresh((current) => current + 1) }
                : previewPath && !isMedia && !isPdf
                  ? {
                      onRefreshSelectedFile: () => {
                        file.refresh();
                        setImageRefresh((current) => current + 1);
                      },
                    }
                  : {})}
            />
          </aside>
        ) : null}
      </div>
    </div>
  );
}
