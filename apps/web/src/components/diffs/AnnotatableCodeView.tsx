import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewHandle, CodeViewProps } from "@pierre/diffs/react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useCallback, useMemo, useState, type ReactNode, type Ref } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { compareFilePaths, fnv1a32, resolveFileDiffPath } from "~/lib/diffRendering";
import {
  buildDiffReviewComment,
  restoreDiffReviewCommentRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

import { nextFileCommentId } from "../files/fileCommentAnnotations";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";
import { useDiffCommentDrafts, type DiffCommentDraft } from "./diffCommentDrafts";
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from "./StyledDiffCodeView";

interface DiffCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  range: SelectedLineRange;
  rangeLabel: string;
  text: string;
}

interface DiffCommentAnnotationGroup {
  entries: DiffCommentAnnotationEntry[];
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableCodeViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;
const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];

function annotationSide(range: SelectedLineRange): AnnotationSide {
  return (range.endSide ?? range.side) === "deletions" ? "deletions" : "additions";
}

function appendAnnotationEntry(
  annotations: ReadonlyArray<DiffCommentLineAnnotation>,
  range: SelectedLineRange,
  entry: DiffCommentAnnotationEntry,
): DiffCommentLineAnnotation[] {
  const side = annotationSide(range);
  const annotationIndex = annotations.findIndex(
    (annotation) => annotation.side === side && annotation.lineNumber === range.end,
  );
  if (annotationIndex < 0) {
    return [
      ...annotations,
      {
        side,
        lineNumber: range.end,
        metadata: { entries: [entry] },
      },
    ];
  }
  return annotations.map((annotation, index) =>
    index === annotationIndex
      ? {
          ...annotation,
          metadata: { entries: [...annotation.metadata.entries, entry] },
        }
      : annotation,
  );
}

type CommentedFile = DiffCommentDraft["file"] & { readonly fileDiff: FileDiffMetadata };
type AnnotatableFiles = ReadonlyArray<CommentedFile & { readonly collapsed: boolean }>;

/**
 * The file a comment is being written on stays as it was, so that the comment stays on its lines,
 * and does not vanish with them, while an agent goes on changing the file.
 */
function keepCommentedFile(
  files: AnnotatableFiles,
  commented: CommentedFile | undefined,
): AnnotatableFiles {
  if (!commented) return files;
  if (files.some((file) => file.fileKey === commented.fileKey)) {
    return files.map((file) =>
      file.fileKey === commented.fileKey ? { ...commented, collapsed: file.collapsed } : file,
    );
  }
  return [...files, { ...commented, collapsed: false }].toSorted((left, right) =>
    compareFilePaths(left.filePath, right.filePath),
  );
}

interface AnnotatableCodeViewProps {
  codeViewKey: string;
  /** Names the chat and what is compared. A comment still being written is kept under it. */
  scopeKey: string;
  files: AnnotatableFiles;
  sectionId: string;
  sectionTitle: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  options: StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>;
  viewerRef?: Ref<AnnotatableCodeViewHandle>;
  onScroll?: CodeViewProps<DiffCommentAnnotationGroup, undefined>["onScroll"];
  className?: string;
  renderCodeViewFooter?: () => ReactNode;
  unsafeCSSExtra?: string;
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderPrefix: (
    fileDiff: FileDiffMetadata,
    fileKey: string,
    collapsed: boolean,
  ) => ReactNode;
  /** Unfold a collapsed file that holds the find match being navigated to. */
  onRevealSearchMatch: (fileKey: string) => void;
}

interface DiffSelectionContext {
  item: CodeViewItem<DiffCommentAnnotationGroup>;
}

export function AnnotatableCodeView({
  codeViewKey,
  scopeKey,
  files: currentFiles,
  sectionId,
  sectionTitle,
  composerDraftTarget,
  options,
  viewerRef,
  onScroll,
  className,
  renderCodeViewFooter,
  unsafeCSSExtra,
  renderHeaderMetadata,
  renderHeaderFilenameSuffix,
  renderHeaderPrefix,
  onRevealSearchMatch,
}: AnnotatableCodeViewProps) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(null);
  const draft = useDiffCommentDrafts((store) => store.byScope[scopeKey]);
  const setDraft = useDiffCommentDrafts((store) => store.setDraft);
  const setText = useDiffCommentDrafts((store) => store.setText);
  // Coming back to an unfinished comment leaves the focus where it is.
  const [begunId, setBegunId] = useState<string | null>(null);
  const draftText = draft?.text ?? "";
  const begunFile = draft?.file;
  const draftFile = useMemo<CommentedFile | undefined>(() => {
    if (!begunFile) return undefined;
    const { fileDiff } = begunFile;
    return fileDiff === null
      ? currentFiles.find((file) => file.fileKey === begunFile.fileKey)
      : { ...begunFile, fileDiff };
  }, [begunFile, currentFiles]);
  const files = useMemo(
    () => keepCommentedFile(currentFiles, draftFile),
    [currentFiles, draftFile],
  );
  const draftId = draft?.id;
  const draftRange = draft?.range;
  const draftLabel = draft?.rangeLabel;
  // Without the text, which would draw the file again on every letter.
  const draftAnnotation = useMemo<DiffCommentLineAnnotation | null>(
    () =>
      draftId === undefined || !draftRange || draftLabel === undefined
        ? null
        : {
            side: annotationSide(draftRange),
            lineNumber: draftRange.end,
            metadata: {
              entries: [
                { id: draftId, kind: "draft", range: draftRange, rangeLabel: draftLabel, text: "" },
              ],
            },
          },
    [draftId, draftLabel, draftRange],
  );
  const items = useMemo<CodeViewDiffItem<DiffCommentAnnotationGroup>[]>(
    () =>
      files.map(({ fileDiff, filePath, fileKey, fileVersion, collapsed }) => {
        const persisted = reviewComments
          .filter(
            (comment) =>
              comment.sectionId === sectionId &&
              comment.filePath === filePath &&
              (comment.fenceLanguage ?? "diff") === "diff",
          )
          .reduce<DiffCommentLineAnnotation[]>((annotations, comment) => {
            const range = restoreDiffReviewCommentRange(fileDiff, comment);
            if (!range) return annotations;
            return appendAnnotationEntry(annotations, range, {
              id: comment.id,
              kind: "comment",
              range,
              rangeLabel: comment.rangeLabel,
              text: comment.text,
            });
          }, []);
        const annotations =
          draftAnnotation && draftFile?.fileKey === fileKey
            ? [...persisted, draftAnnotation]
            : persisted;
        return {
          id: fileKey,
          type: "diff",
          fileDiff,
          annotations,
          collapsed,
          version: fnv1a32(
            `${fileVersion}:${collapsed ? "1" : "0"}:${annotations
              .flatMap((annotation) =>
                annotation.metadata.entries.map(
                  (entry) => `${entry.id}:${entry.rangeLabel}:${entry.text}`,
                ),
              )
              .join(":")}`,
          ),
        };
      }),
    [draftAnnotation, draftFile, files, reviewComments, sectionId],
  );

  const removeEntry = useCallback(
    (entryId: string) => {
      setSelectedLines(null);
      if (draftId === entryId) setDraft(scopeKey, null);
      else removeReviewComment(composerDraftTarget, entryId);
    },
    [composerDraftTarget, draftId, removeReviewComment, scopeKey, setDraft],
  );

  const submitEntry = useCallback(
    (entryId: string, text: string) => {
      if (draft?.id !== entryId || !draftFile) return;
      const comment = buildDiffReviewComment({
        id: draft.id,
        sectionId,
        sectionTitle,
        filePath: draftFile.filePath,
        fileDiff: draftFile.fileDiff,
        range: draft.range,
        text,
      });
      if (!comment) return;
      addReviewComment(composerDraftTarget, comment);
      setSelectedLines(null);
      setDraft(scopeKey, null);
    },
    [
      addReviewComment,
      composerDraftTarget,
      draft,
      draftFile,
      scopeKey,
      sectionId,
      sectionTitle,
      setDraft,
    ],
  );

  const beginComment = useCallback(
    (range: SelectedLineRange | null, context: DiffSelectionContext) => {
      if (!range) return;
      const item = context.item;
      if (item.type !== "diff") return;
      // Read from the item, not the file list, so this callback keeps its identity as
      // patches arrive; the viewer re-applies its options whenever it changes.
      const id = nextFileCommentId();
      const filePath = resolveFileDiffPath(item.fileDiff);
      const comment = buildDiffReviewComment({
        id,
        sectionId,
        sectionTitle,
        filePath,
        fileDiff: item.fileDiff,
        range,
        text: "",
      });
      if (!comment) return;
      setBegunId(id);
      setDraft(scopeKey, {
        id,
        range,
        rangeLabel: comment.rangeLabel,
        text: "",
        file: {
          fileDiff: item.fileDiff,
          filePath,
          fileKey: item.id,
          fileVersion: item.version ?? 0,
        },
      });
    },
    [scopeKey, sectionId, sectionTitle, setDraft],
  );

  const hasOpenComment = draftFile !== undefined;
  return (
    <StyledDiffCodeView<DiffCommentAnnotationGroup>
      key={codeViewKey}
      {...(viewerRef ? { viewerRef } : {})}
      {...(onScroll ? { onScroll } : {})}
      {...(className ? { className } : {})}
      {...(unsafeCSSExtra ? { unsafeCSSExtra } : {})}
      {...(renderHeaderMetadata
        ? {
            renderHeaderMetadata: (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
              item.type === "diff" ? renderHeaderMetadata(item.fileDiff) : null,
          }
        : {})}
      {...(renderCodeViewFooter ? { renderCodeViewFooter } : {})}
      items={items}
      selectedLines={selectedLines}
      onSelectedLinesChange={setSelectedLines}
      onRevealSearchMatch={(item) => onRevealSearchMatch(item.id)}
      options={{
        ...options,
        enableGutterUtility: !hasOpenComment,
        enableLineSelection: !hasOpenComment,
        onGutterUtilityClick: beginComment,
      }}
      renderHeaderFilenameSuffix={(item) =>
        item.type === "diff" ? renderHeaderFilenameSuffix(item.fileDiff) : null
      }
      renderHeaderPrefix={(item) =>
        item.type === "diff"
          ? renderHeaderPrefix(item.fileDiff, item.id, item.collapsed === true)
          : null
      }
      renderAnnotation={(...[annotation]) => {
        const hasDraft = annotation.metadata.entries.some((entry) => entry.kind === "draft");
        return (
          <div
            className={hasDraft ? "py-1" : "divide-y divide-border/30 border-y border-border/30"}
          >
            {annotation.metadata.entries.map((entry) => (
              <DiffCommentAnnotation
                key={entry.id}
                kind={entry.kind}
                rangeLabel={entry.rangeLabel}
                text={entry.kind === "draft" ? draftText : entry.text}
                focusOnMount={entry.id === begunId}
                onTextChange={(text) => setText(scopeKey, text)}
                onCancel={() => removeEntry(entry.id)}
                onComment={(text) => submitEntry(entry.id, text)}
                onDelete={() => removeEntry(entry.id)}
              />
            ))}
          </div>
        );
      }}
    />
  );
}
