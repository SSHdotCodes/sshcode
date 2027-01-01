import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  ComposerAutocorrectExtension,
  keepComposerWordsAsTyped,
  setComposerAutocorrectEnabled,
} from "./composerAutocorrect";
import {
  getComposerAutocorrector,
  refreshComposerPersonalWords,
  rememberLearnedWord,
} from "./composerAutocorrectLoader";
import { useAtomValue } from "@effect/atom-react";
import { ComposerModelExtension } from "./ComposerModelMentionNode";
import { modelMentionKey, modelMentionKeysAtom } from "./chat/ModelMentionChip";
import {
  ComposerModelMentionsExtension,
  modelMentionTransaction,
  setComposerModelExists,
} from "./composerModelPlugin";
import { ComposerEmojiMenu } from "./ComposerEmojiMenu";
import { ComposerReadingDirectionExtension } from "./composerReadingDirection";
import { parseLinkChip } from "@t3tools/shared/githubLinks";
import { GitHubIcon, HuggingFaceIcon } from "./Icons";
import { ContextChipLabel } from "./ContextChip";
import { composerGithubLinkPlugin } from "./composerGithubLink";
import { skillCommandLabel } from "~/skillCommandLabel";
import {
  Extension,
  findChildren,
  InputRule,
  Node,
  wrappingInputRule,
  type JSONContent,
} from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Fragment, Mark, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { newlineInCode, splitBlockKeepMarks } from "@tiptap/pm/commands";
import { isHistoryTransaction, undoDepth } from "@tiptap/pm/history";
import {
  EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { NodeType, ResolvedPos } from "@tiptap/pm/model";
import type {
  AssistantCitation,
  ComposerContextClipboardFragment,
  ServerProviderSkill,
} from "@t3tools/contracts";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { Editor, EditorEvents } from "@tiptap/react";
import { saveComposerHistory, restoreComposerHistory } from "../composerUndoHistory";
import { KeptEditorContent, useKeptEditor } from "../hooks/useKeptEditor";
import { markUnusedComposerUndo } from "../keybindings";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  isCollapsedCursorAdjacentToInlineToken,
  pastedPathQueryLength,
} from "~/composer-logic";
import {
  collectComposerPromptInlineTokens,
  selectionTouchesMentionBoundary,
} from "~/composer-editor-mentions";
import {
  buildDocJson,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  buildTiptapContent,
  caretTakesMarksBefore,
  convertBulletItemToTask,
  ComposerCodeExtension,
  ComposerStarterKit,
  ComposerUnderscoreExtension,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
  flatToCollapsed,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
  taskCheckAttributes,
  serializeSelection,
  splitOrLiftListItem,
  stepCaretAcrossStyledEdge,
  type SkillMeta,
} from "~/composer-rich-text-doc";
import {
  convertCodeFenceOnEnter,
  exitCodeBlockOnClosingFence,
  exitCodeBlockOnTrailingBlankLines,
  indentCodeBlock,
  indentedNewlineInCodeBlock,
  selectionInOneCodeBlock,
} from "~/composer-code-block";
import {
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
  markAsClipboardEdit,
} from "~/composer-undo-grouping";
import { carryDraftEdit, carryDraftPosition } from "~/composerDraftCarry";
import {
  attachmentContextIds,
  type ComposerAttachmentIds,
  collectInlineContextIds,
  type ComposerInlineReference,
  formatInlineContextReference,
  inlineContextReferenceReplacement,
} from "~/lib/composerContextReferences";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { cn, isMacPlatform } from "~/lib/utils";
import { basenameOfPath } from "~/pierre-icons";
import { WorkspaceEntryTooltip } from "./chat/WorkspaceEntryIcon";
import { FileTagChipContent } from "./chat/FileTagChip";
import { SkillChipIcon } from "./chat/SkillInlineText";
import { AssistantCitationChip } from "./chat/AssistantCitationChip";
import { getTimelinePageScrollKey } from "./chat/pageScrollController";
import { ContextChipPopover } from "./contextChipParts";
import { Button } from "./ui/button";
import { ContextChip } from "./ContextChip";
import {
  CHIP_NODE_SELECTION_CLASS_NAME,
  ComposerContextActionsContext,
  ComposerContextReferenceChip,
  ComposerContextRecordsContext,
} from "./composerContextPresentation";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { ComposerCodeBlockNodeView } from "./chat/ComposerCodeBlockNodeView";
import { resolveAssistantCitationCommentDismissal } from "./chat/assistantCitationCommentDismissal";
import { composerCodeBlockHighlight } from "./composerCodeBlockHighlight";
import {
  importPastedComposerText,
  readPastedLiteralText,
  readPastedPlainText,
} from "./composerInlineTokenPaste";
import { didComposerSelectionChangeVisibly } from "./composerSelection";
import {
  captureComposerAttachmentInsertion,
  AttachmentStep,
  type ComposerAttachmentInsertion,
} from "./composerAttachmentInsertion";
import type { ComposerDraftContextRecords } from "./composerContextPresentation";

export interface ComposerPromptEditorHandle {
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  readSelectionRange: () => { start: number; end: number };
  captureAttachmentInsertion: () => ComposerAttachmentInsertion | undefined;
  /** The returned Undo only works while this is still the latest edit. */
  removeAttachments: (batch: ComposerAttachmentIds) => (() => boolean) | null;
  /**
   * Pastes copied text where `insertion` was captured, together with chips for the files copied with
   * it, as one step to undo. `onUndone` hears that undo, for files that have no chip in the text.
   */
  pasteWithFiles: (input: {
    clipboardData: Pick<DataTransfer, "getData">;
    references: ReadonlyArray<ComposerInlineReference>;
    insertion: ComposerAttachmentInsertion | undefined;
    onUndone?: (() => void) | undefined;
  }) => void;
  requestCitationComment: (request: ComposerCitationCommentRequest) => void;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  };
  /**
   * True when a collapsed caret sits on the first ("start") or last ("end")
   * visual line, counting soft wraps. Prompt history only claims ArrowUp and
   * ArrowDown at these edges so arrows still move the caret inside multiline
   * text.
   */
  isCaretOnVisualEdge: (edge: "start" | "end") => boolean;
  /** The browser may still replace the last phrase even when Send is clicked. */
  pendingInputWarning: () => string | null;
  /** For a message being sent: no typo fix still on its way may change it any more. */
  keepWordsAsTyped: () => void;
}

export interface ComposerPromptEditorProps {
  historyKey?: string | undefined;
  /** Whose text this is while no history is kept, so undo never reaches into another chat's. */
  ownerKey?: string | undefined;
  /** The guest entry ships these styles in its CSP-approved stylesheet. */
  disableInjectedStyles?: boolean;
  value: string;
  cursor: number;
  /**
   * Render Markdown styling (bold, italic, code, strike, task checkboxes).
   * Off renders the same Tiptap engine as plain text: every marker stays a
   * literal character.
   */
  richTextEnabled?: boolean;
  /** Preserve editor answers verbatim, without Markdown or context chips. */
  literalText?: boolean;
  /** Fix typos as the user types (letters only), with an on-device model. */
  autocorrectEnabled?: boolean;
  /** Draft records behind the prompt's context references, keyed by context id. */
  contextRecords: ComposerDraftContextRecords;
  /** Structured clipboard payload for the given referenced ids, or null to skip. */
  buildContextClipboardFragment?:
    | ((contextIds: ReadonlyArray<string>) => string | null)
    | undefined;
  /** Imports a structured paste's records; returns ids that changed. */
  importContextFragment?:
    | ((fragment: ComposerContextClipboardFragment) => ReadonlyMap<string, string>)
    | undefined;
  skills: ReadonlyArray<ServerProviderSkill>;
  disabled: boolean;
  placeholder: string;
  ariaLabel?: string | undefined;
  ariaDescribedBy?: string | undefined;
  /** Identifies an editor with suggestions, even while its list is closed. */
  suggestionListId?: string | undefined;
  /** References the highlighted option only while its list is rendered. */
  activeSuggestionId?: string | undefined;
  /** Reads suggestion state at paste time, including Escape dismissal. */
  isPathQueryActive?: () => boolean;
  containerClassName?: string;
  className?: string;
  placeholderClassName?: string;
  onChange: (
    nextValue: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    contextIds: string[],
  ) => void;
  /** Restoring a selection must never publish text to the draft that just closed. */
  onRestoreCursor?: (cursor: number) => void;
  onVisibleSelectionChange?: () => void;
  onCommandKeyDown?: (key: string, event: KeyboardEvent, isTaskItem?: boolean) => boolean;
  /** Before the text undoes anything. True when there was something newer to undo than the text. */
  onUndo?: () => boolean;
  onAttachmentHistory?: (step: AttachmentStep) => void;
  onPageScrollKeyDown?: (key: "PageUp" | "PageDown") => void;
  onPageScrollKeyUp?: (key: string) => void;
  onPageScrollRelease?: () => void;
  onCitationSubmitAndSend?: () => void;
  /**
   * Called when a new controlled value replaces the document while a citation
   * comment is unsaved. The comment is saved into `replacedValue`, giving
   * `savedValue`, so the owner of `replacedValue` can keep it.
   */
  onCitationDraftSave?: (replacedValue: string, savedValue: string) => void;
  onPaste: React.ClipboardEventHandler<HTMLElement>;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}

export type ComposerCitationCommentRequest = {
  previousValue: string;
  value: string;
  citationStart: number;
  sourceAnchor: AssistantCitationSourceAnchor;
  insertedSpaces: CitationInsertedSpaces;
};

// Spaces added around a freshly inserted citation, removed with it if its comment is cancelled.
type CitationInsertedSpaces = { before: boolean; after: boolean };

type OpenCitationComment = {
  key: string;
  sourceAnchor?: AssistantCitationSourceAnchor;
  removeOnCancel?: CitationInsertedSpaces;
};

const ComposerCitationCommentContext = createContext<{
  openComment: OpenCitationComment | null;
  onOpenChange: (citeKey: string, open: boolean) => void;
  onDraftChange: (citeKey: string, comment: string) => void;
  onSubmitAndSend: () => void;
}>({
  openComment: null,
  onOpenChange: () => {},
  onDraftChange: () => {},
  onSubmitAndSend: () => {},
});

const RichComposerSkillsContext = createContext<ReadonlyArray<ServerProviderSkill>>([]);

const SURROUND_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "'": "'",
  '"': '"',
  "“": "”",
  "`": "`",
  "<": ">",
  "«": "»",
  "*": "*",
  _: "_",
};

function resolvedThemeFromDocument(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

// ── Inline atom nodes (chips) ─────────────────────────────────────────────

const ComposerMentionExtension = Node.create({
  name: "composer-mention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      path: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-mention]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-mention": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerMentionNodeView);
  },
});

function ComposerMentionNodeView({ node }: NodeViewProps) {
  const label = usePrivacyLabel();
  const actions = use(ComposerContextActionsContext);
  const path = (node.attrs.path as string) ?? "";
  const chip = (
    <ContextChip
      kind="mention"
      render={<button type="button" />}
      onClick={() => actions.openMention(path)}
      aria-label={`Preview ${label("File", path, path)}`}
      contentEditable={false}
      spellCheck={false}
      data-composer-mention-chip="true"
    >
      <FileTagChipContent
        path={path}
        environmentId={actions.environmentId}
        cwd={actions.cwd}
        label={label("File", path, basenameOfPath(path))}
        theme={resolvedThemeFromDocument()}
      />
    </ContextChip>
  );
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <Tooltip>
        <TooltipTrigger render={chip} />
        <TooltipPopup side="top">
          <WorkspaceEntryTooltip
            path={path}
            environmentId={actions.environmentId}
            cwd={actions.cwd}
          />
        </TooltipPopup>
      </Tooltip>
    </NodeViewWrapper>
  );
}

const ComposerSkillExtension = Node.create({
  name: "composer-skill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-skill]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-skill": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerSkillNodeView);
  },
});

function ComposerSkillNodeView({ node }: NodeViewProps) {
  const actions = use(ComposerContextActionsContext);
  const skills = use(RichComposerSkillsContext);
  const skillName = (node.attrs.skillName as string) ?? "";
  const skillLabel = (node.attrs.skillLabel as string) || skillName;
  const skillDescription = (node.attrs.skillDescription as string | null) ?? null;
  const skill = skills.find((candidate) => candidate.name === skillName);
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <ContextChipPopover
        kind="skill"
        icon={<SkillChipIcon />}
        label={skillLabel}
        accessibleLabel={`Skill ${skillLabel}`}
      >
        <div className="space-y-3 p-2 text-sm">
          <p className="font-medium">{skillLabel}</p>
          <p>
            {skill?.description ??
              skillDescription ??
              "No description is available for this skill."}
          </p>
          {skill?.path ? (
            <Button variant="outline" size="sm" onClick={() => actions.openMention(skill.path)}>
              View instructions
            </Button>
          ) : null}
        </div>
      </ContextChipPopover>
    </NodeViewWrapper>
  );
}

const ComposerCitationExtension = Node.create({
  name: "composer-citation",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-citation]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-citation": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerCitationNodeView);
  },
});

function ComposerCitationNodeView({ node, editor, getPos }: NodeViewProps) {
  const commentContext = use(ComposerCitationCommentContext);
  const { cwd } = use(ComposerContextActionsContext);
  const citation = node.attrs.citation as AssistantCitation;
  const citeKey = node.attrs.citeKey as string;
  const commentTarget =
    commentContext.openComment?.key === citeKey ? commentContext.openComment : null;

  const nodePos = useCallback(() => {
    const pos = typeof getPos === "function" ? getPos() : null;
    return typeof pos === "number" ? pos : null;
  }, [getPos]);

  const onSaveComment = useCallback(
    (comment: string, sending = false): boolean => {
      if (!editor.isEditable) return false;
      const pos = nodePos();
      if (pos === null) return false;
      const current = editor.state.doc.nodeAt(pos);
      if (!current || current.type.name !== "composer-citation") return false;
      const currentCitation = current.attrs.citation as AssistantCitation;
      const next = withAssistantCitationComment(currentCitation, comment);
      const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
        ...current.attrs,
        citation: next,
        source: serializeAssistantCitation(next),
      });
      // Restoring focus on close moves the caret here. Do it before sending so that
      // selection change cannot write the old prompt back over the cleared draft.
      if (sending) tr.setSelection(TextSelection.create(tr.doc, pos + current.nodeSize));
      editor.view.dispatch(tr);
      return true;
    },
    [editor, nodePos],
  );

  // Undo a fresh insertion: drop the chip and the spaces inserted with it.
  const removeOnCancel = commentTarget?.removeOnCancel;
  const onRemove = useCallback(() => {
    if (!editor.isEditable || !removeOnCancel) return;
    const pos = nodePos();
    if (pos === null) return;
    const { doc } = editor.state;
    const current = doc.nodeAt(pos);
    if (!current) return;
    const end = pos + current.nodeSize;
    const from = removeOnCancel.before && doc.textBetween(pos - 1, pos) === " " ? pos - 1 : pos;
    const to = removeOnCancel.after && doc.textBetween(end, end + 1) === " " ? end + 1 : end;
    editor.chain().focus().deleteRange({ from, to }).run();
  }, [editor, nodePos, removeOnCancel]);

  // Put the caret right after the chip so Enter sends and typing continues the prompt.
  const onRestoreFocus = useCallback(() => {
    if (!editor.isEditable) return;
    const pos = nodePos();
    if (pos === null) return;
    const current = editor.state.doc.nodeAt(pos);
    if (!current || current.type.name !== "composer-citation") return;
    editor.commands.focus(pos + current.nodeSize);
  }, [editor, nodePos]);

  return (
    <NodeViewWrapper
      as="span"
      className="inline-flex min-w-0 max-w-full select-none"
      contentEditable={false}
      spellCheck={false}
      data-composer-citation-chip="true"
      onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
        // Tab from the comment button returns to the caret after the chip.
        if (
          !editor.isEditable ||
          event.key !== "Tab" ||
          event.shiftKey ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey ||
          !(event.target instanceof HTMLElement) ||
          event.target.dataset.citationCommentTrigger === undefined
        ) {
          return;
        }
        event.preventDefault();
        onRestoreFocus();
      }}
    >
      <AssistantCitationChip
        citation={citation}
        cwd={cwd}
        composer
        commentEditor={{
          open: commentTarget !== null,
          sourceAnchor: commentTarget?.sourceAnchor,
          onOpenChange: (open) => {
            if (open && !editor.isEditable) return;
            commentContext.onOpenChange(citeKey, open);
          },
          ...(removeOnCancel ? { onCancel: onRemove } : {}),
          onSave: onSaveComment,
          onDraftChange: (comment) => commentContext.onDraftChange(citeKey, comment),
          onSaveAndSend: (comment) => {
            if (!onSaveComment(comment, true)) return false;
            commentContext.onSubmitAndSend();
            return true;
          },
          onRestoreFocus,
        }}
      />
    </NodeViewWrapper>
  );
}

const ComposerGithubLinkExtension = Node.create({
  name: "composer-github-link",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { source: { default: "" }, label: { default: "" } };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-github-link]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-github-link": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerGithubLinkNodeView);
  },
  addProseMirrorPlugins() {
    return [composerGithubLinkPlugin()];
  },
});

function ComposerGithubLinkNodeView({ node }: NodeViewProps) {
  const source = node.attrs.source as string;
  const label = usePrivacyLabel();
  const address = label("Site", source, source);
  const SiteIcon = parseLinkChip(source)?.site === "huggingface" ? HuggingFaceIcon : GitHubIcon;
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME} contentEditable={false}>
      <Tooltip>
        <TooltipTrigger
          render={
            <ContextChip
              render={<a href={source} target="_blank" rel="noopener noreferrer" />}
              aria-label={`Open ${address}`}
            >
              <SiteIcon />
              <ContextChipLabel>
                {label("Site", source, node.attrs.label as string)}
              </ContextChipLabel>
            </ContextChip>
          }
        />
        <TooltipPopup side="top">{address}</TooltipPopup>
      </Tooltip>
    </NodeViewWrapper>
  );
}

const ComposerContextReferenceExtension = Node.create({
  name: "composer-context-reference",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-context-reference]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-context-reference": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerContextReferenceNodeView);
  },
});

function ComposerContextReferenceNodeView({ node }: NodeViewProps) {
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <ComposerContextReferenceChip
        kind={(node.attrs.kind as string) ?? ""}
        contextId={(node.attrs.contextId as string) ?? ""}
        label={(node.attrs.label as string) ?? ""}
      />
    </NodeViewWrapper>
  );
}

// ── Marker reveal (show ** when the cursor is on styled text) ──────────────

type StyledRange = {
  from: number;
  to: number;
  markers: { at: number; side: number; text: string }[];
};

function collectStyledRanges(doc: ProseMirrorNode): StyledRange[] {
  const ranges: StyledRange[] = [];
  const map = serializeEditorDoc(doc);
  let range: StyledRange | null = null;
  let openLength = 0;
  for (const run of map.runs) {
    // A fence is drawn as a block, not revealed a character at a time, so its
    // delimiters never become marker widgets.
    if (run.nodeName === "codeBlock") continue;
    if (run.openLen > 0) {
      range ??= { from: run.pmPos, to: run.pmPos, markers: [] };
      range.markers.push({
        at: run.pmPos,
        side: -1,
        text: map.value.slice(run.mdStart, run.mdStart + run.openLen),
      });
    }
    if (range === null) continue;
    range.to = run.pmPos + run.docLen;
    if (run.closeLen > 0) {
      const end = run.mdStart + run.mdLen;
      range.markers.push({
        at: range.to,
        side: -2,
        text: map.value.slice(end - run.closeLen, end),
      });
    }
    openLength += run.openLen - run.closeLen;
    if (openLength === 0) {
      ranges.push(range);
      range = null;
    }
  }
  return ranges;
}

/**
 * A typed marker becomes a list item that remembers the marker it was typed
 * with, so the stored Markdown keeps `*` or `3)` rather than a canonical `-`.
 *
 * `- ` alone is not enough for a dash: it waits for the first character after
 * the space, which it carries into the new item. That is what lets the GFM
 * task gesture `- [ ] ` or `- [x] ` be typed whole and reach the task rule,
 * instead of being cut off by an instant bullet. A `- ` left on its own is
 * still a bullet the next time the draft is rebuilt.
 */
function listMarkerInputRule(find: RegExp, listType: "bulletList" | "orderedList"): InputRule {
  return new InputRule({
    find,
    handler: ({ state, range, match, chain }) => {
      const marker = match.groups?.marker ?? "-";
      const space = match.groups?.space ?? " ";
      const carried = match.groups?.carried ?? "";
      // Top-level paragraphs only: inside an item or a quote the new list
      // would nest under a line the stored draft writes flat.
      const $from = state.doc.resolve(range.from);
      if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
      const command = chain()
        .deleteRange(range)
        .wrapInList(
          listType,
          listType === "orderedList" ? { start: Number.parseInt(marker, 10) || 1 } : {},
        )
        .updateAttributes("listItem", { marker, space });
      (carried ? command.insertContent(carried) : command).run();
      return undefined;
    },
  });
}

/**
 * `[ ] ` at the start of an existing bullet item turns it into a task, for
 * items that were already a list when the checkbox was wanted. New tasks are
 * typed whole, `- [ ] `, and reach the task rule directly.
 */
const bulletToTaskInputRule = new InputRule({
  find: /^\[([ xX])\] $/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    const item = $from.node(-1);
    if ($from.parent.type.name !== "paragraph" || item?.type.name !== "listItem") return null;
    if (!["-", "*", "+"].includes((item.attrs as { marker?: string }).marker ?? "")) return null;
    chain()
      .command(({ tr }) => {
        convertBulletItemToTask(tr, range.from, range.to, match[1]!);
        return true;
      })
      .run();
    return undefined;
  },
});

/** `- [ ] ` or `- [x] ` at a top-level paragraph, for the same reason as the list markers. */
function taskInputRule(type: NodeType): InputRule {
  const rule = wrappingInputRule({
    find: /^- \[([ xX])\] $/,
    type,
    getAttributes: (match) => taskCheckAttributes(match[1]!),
  });
  return new InputRule({
    find: rule.find,
    handler: (props) =>
      props.state.doc.resolve(props.range.from).depth === 1 ? rule.handler(props) : null,
  });
}

function hasAncestor($pos: ResolvedPos, name: string): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type.name === name) return true;
  }
  return false;
}

/**
 * `> ` at the start of a top-level paragraph opens a quote. Not inside a list:
 * a quote holds prose lines, and a list item is not one.
 */
const blockquoteInputRule = new InputRule({
  find: /^>(\s)$/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .wrapIn("blockquote", { prefix: `>${match[1] ?? " "}` })
      .run();
    return undefined;
  },
});

/**
 * `---` becomes a rule as the third dash lands; `***` and `___` need a space
 * after them so typing bold or an underscore is not interrupted, matching
 * Tiptap's own rule. Only at a top-level paragraph: the list and quote
 * serializers have no line to write a rule into. The typed characters are
 * kept as the rule's source, and `setHorizontalRule` adds a paragraph after a
 * rule at the end so the caret has somewhere to go.
 */
const horizontalRuleInputRule = new InputRule({
  find: /^(---|\*\*\*|___)\s?$/,
  handler: ({ state, range, match, chain }) => {
    const source = match[0] ?? "---";
    if (!source.startsWith("---") && !/\s$/.test(source)) return null;
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .setHorizontalRule()
      .command(({ tr }) => {
        // The rule is the block before the caret's paragraph.
        const $pos = tr.selection.$from;
        const index = $pos.index(0) - 1;
        if (index < 0) return true;
        const rulePos = $pos.posAtIndex(index, 0);
        const rule = tr.doc.nodeAt(rulePos);
        if (rule?.type.name === "horizontalRule") {
          tr.setNodeMarkup(rulePos, undefined, { ...rule.attrs, source });
        }
        return true;
      })
      .run();
    return undefined;
  },
});

/**
 * `# ` through `###### ` at a top-level paragraph make a heading. The space
 * is required, which is exactly what keeps `#1234` a pull request reference
 * with its picker rather than a heading. Not inside lists or quotes, whose
 * serializers have no line for one.
 */
const headingInputRule = new InputRule({
  find: /^(#{1,6})(\s)$/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .setNode("heading", { level: match[1]?.length ?? 1, space: match[2] ?? " " })
      .run();
    return undefined;
  },
});

/** Whether the caret sits inside a fenced code block. */
function isInCodeBlock(view: EditorView): boolean {
  return view.state.selection.$from.parent.type.spec.code === true;
}

/**
 * Returns the active marks when the caret or entire selection sits within a single inline code
 * span, or `null` otherwise. Preserving the span's marks lets a paste replace the whole span
 * without losing its code mark at the left edge.
 */
function inlineCodeMarksAtSelection(view: EditorView): readonly Mark[] | null {
  const { selection, schema, storedMarks } = view.state;
  const codeMark = schema.marks.code;
  if (!codeMark) return null;
  const { empty, $from, $to } = selection;
  if (empty) {
    const marks = storedMarks ?? $from.marks();
    return codeMark.isInSet(marks) ? marks : null;
  }
  if (!$from.sameParent($to)) return null;
  const marks = $from.nodeAfter?.marks ?? [];
  if (!codeMark.isInSet(marks)) return null;
  let sameSpan = true;
  $from.parent.nodesBetween($from.parentOffset, $to.parentOffset, (node) => {
    sameSpan &&= node.isText && Mark.sameSet(node.marks, marks);
  });
  return sameSpan ? marks : null;
}

const MarkerPluginKey = new PluginKey("composer-rich-markers");

const ComposerMarkerPlugin = new Plugin({
  key: MarkerPluginKey,
  state: {
    init: (_, state) => decorationsForSelection(state),
    apply: (tr, old, _, state) =>
      tr.docChanged || tr.selectionSet || tr.storedMarksSet ? decorationsForSelection(state) : old,
  },
  props: {
    decorations(state) {
      return MarkerPluginKey.getState(state);
    },
  },
});

function decorationsForSelection(state: EditorState): DecorationSet {
  const { doc, selection } = state;
  // Markers at the caret render after it while it types with the marks before
  // the edge. Shifting keeps closers ahead of openers at a shared position.
  const caretSide = caretTakesMarksBefore(state) ? 3 : 0;
  const decorations: Decoration[] = [];
  if (!selection.empty) {
    doc.nodesBetween(selection.from, selection.to, (node, pos) => {
      if (node.type.name.startsWith("composer-")) {
        decorations.push(
          Decoration.node(pos, pos + node.nodeSize, { class: "composer-chip-range-selected" }),
        );
        return false;
      }
      return true;
    });
  }
  for (const range of collectStyledRanges(doc)) {
    const active = selection.empty
      ? selection.from >= range.from && selection.from <= range.to
      : selection.from < range.to && selection.to > range.from;
    if (!active) continue;
    for (const { at, side: baseSide, text } of range.markers) {
      const side = selection.empty && at === selection.from ? baseSide + caretSide : baseSide;
      const marker = document.createElement("span");
      marker.className = "composer-rich-marker";
      marker.textContent = text;
      marker.setAttribute("aria-hidden", "true");
      decorations.push(
        Decoration.widget(at, marker, { side, key: `marker-${at}-${side}-${marker.textContent}` }),
      );
    }
  }
  return DecorationSet.create(doc, decorations);
}

const ComposerBoldSelectionOnlyExtension = Extension.create({
  name: "composerBoldSelectionOnly",
  priority: 1000,
  addKeyboardShortcuts() {
    const ignoreWithoutSelection = () => this.editor.state.selection.empty;
    return { "Mod-b": ignoreWithoutSelection, "Mod-B": ignoreWithoutSelection };
  },
});

const ComposerMarkersExtension = Extension.create({
  name: "composer-rich-markers",
  addProseMirrorPlugins() {
    return [ComposerMarkerPlugin];
  },
});

// Document model (markdown ⇄ ProseMirror) lives in ~/composer-rich-text-doc so
// unit tests can round-trip it without a browser.
// ── Editor component ───────────────────────────────────────────────────────

type TiptapEditor = Editor;

// Pausing native caret blink after 15s of rest keeps Chromium's compositor idle when nothing changes.
function installSteadyIdleCaret(editor: TiptapEditor) {
  if (typeof CSS === "undefined" || !CSS.supports?.("caret-animation", "manual")) return;
  const { view } = editor;
  const controller = new AbortController();
  const idleDelayMs = 15_000;
  let timer: number | undefined;
  let activeUntil = 0;

  const clearIdle = () => {
    window.clearTimeout(timer);
    timer = undefined;
    view.dom.removeAttribute("data-idle-caret");
  };

  const settle = () => {
    const remaining = activeUntil - performance.now();
    if (remaining > 0) {
      timer = window.setTimeout(settle, remaining);
      return;
    }
    timer = undefined;
    if (view.hasFocus() && !view.composing) {
      view.dom.setAttribute("data-idle-caret", "");
    }
  };

  const wake = () => {
    activeUntil = performance.now() + idleDelayMs;
    if (timer !== undefined) return;
    view.dom.removeAttribute("data-idle-caret");
    timer = window.setTimeout(settle, idleDelayMs);
  };

  const onSelectionUpdate = () => {
    if (view.hasFocus()) wake();
  };

  for (const eventType of [
    "focus",
    "keydown",
    "pointerdown",
    "beforeinput",
    "compositionstart",
    "compositionend",
  ]) {
    view.dom.addEventListener(eventType, wake, { signal: controller.signal });
  }
  view.dom.addEventListener("blur", clearIdle, { signal: controller.signal });
  editor.on("selectionUpdate", onSelectionUpdate);
  if (view.hasFocus()) wake();

  return () => {
    controller.abort();
    editor.off("selectionUpdate", onSelectionUpdate);
    clearIdle();
  };
}

const subscribeToNothing = () => () => {};

export function ComposerPromptEditorTiptap(props: ComposerPromptEditorProps) {
  // Extensions are creation-time, so changing text mode remounts the editor.
  // Every mode initializes from the controlled value, preserving the draft.
  const mode = props.literalText ? "literal" : props.richTextEnabled ? "rich" : "plain";
  const nextHistoryKey = props.historyKey ? `${mode}:${props.historyKey}` : undefined;
  const nextKey = nextHistoryKey ?? `${mode}:unkept:${props.ownerKey ?? ""}`;
  const hadFocusRef = useRef(false);
  const mountedEditorRef = useRef<TiptapEditor | null>(null);
  const group = `${mode}:${props.ownerKey ?? ""}`;
  const [shown, setShown] = useState({ key: nextKey, historyKey: nextHistoryKey, group });
  // A question that arrives while an input method composes takes the message over in a new editor.
  // The word would be typed into both, so the new editor waits until it is finished.
  const isComposing = useSyncExternalStore(subscribeToNothing, () => {
    const editor = mountedEditorRef.current;
    return editor !== null && !editor.isDestroyed && editor.view.composing;
  });
  const isHeld =
    shown.key !== nextKey && shown.group === group && isComposing && props.disabled !== true;
  if (shown.key !== nextKey && !isHeld) {
    setShown({ key: nextKey, historyKey: nextHistoryKey, group });
  }
  useEffect(() => {
    if (!isHeld) return;
    const timer = window.setInterval(() => {
      if (mountedEditorRef.current?.view.composing) return;
      setShown({ key: nextKey, historyKey: nextHistoryKey, group });
    }, 50);
    return () => window.clearInterval(timer);
  }, [group, isHeld, nextHistoryKey, nextKey]);
  return (
    <ComposerPromptEditorTiptapInner
      key={isHeld ? shown.key : nextKey}
      {...props}
      historyKey={isHeld ? shown.historyKey : nextHistoryKey}
      hadFocusRef={hadFocusRef}
      mountedEditorRef={mountedEditorRef}
    />
  );
}

/**
 * Starts a new undo step when the kind of change switches (typing, deleting,
 * a paste or a store rewrite), the way the Lexical composer grouped undo.
 * Runs as dispatch middleware because the grouping has to be decided before
 * the history plugin applies the transaction.
 */
const ComposerUndoGroupingExtension = Extension.create<
  Record<string, never>,
  { previous: ComposerChangeKind | null }
>({
  name: "composer-undo-grouping",
  addStorage() {
    return { previous: null };
  },
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupUndoByChangeKind(
      transaction,
      this.storage.previous,
      this.editor.state.selection,
    );
    next(transaction);
  },
});

function composerListExtensions() {
  return [
    ...ComposerListExtensions.map((extension) =>
      extension.name === "listItem"
        ? extension
        : extension.extend({
            addInputRules() {
              return this.name === "bulletList"
                ? [
                    listMarkerInputRule(/^(?<marker>[*+])(?<space>\s)$/, "bulletList"),
                    listMarkerInputRule(
                      /^(?<marker>-)(?<space>[ \t]+)(?<carried>[^\s[])$/,
                      "bulletList",
                    ),
                  ]
                : [listMarkerInputRule(/^(?<marker>\d+[.)])(?<space>\s)$/, "orderedList")];
            },
          }),
    ),
    ComposerTaskListExtension,
    ComposerTaskItemExtension.extend({
      addInputRules() {
        return [taskInputRule(this.type), bulletToTaskInputRule];
      },
    }),
  ];
}

function keepTransaction(tr: Transaction) {
  return tr;
}

// The compiler can read a callback's property chain while rendering. Tiptap throws
// on view.dom until useKeptEditor mounts it, so read the element only when called.
function mountedEditorDom(editor: TiptapEditor) {
  return editor.view.dom;
}

function ComposerPromptEditorTiptapInner(
  props: ComposerPromptEditorProps & {
    /** Whether the editor this one replaces was being typed in when it went away. */
    hadFocusRef: React.RefObject<boolean>;
    mountedEditorRef: React.RefObject<TiptapEditor | null>;
  },
) {
  const {
    value,
    cursor,
    richTextEnabled,
    literalText = false,
    autocorrectEnabled = false,
    contextRecords,
    buildContextClipboardFragment,
    importContextFragment,
    skills,
    disabled,
    placeholder,
    ariaLabel = "Message",
    ariaDescribedBy,
    suggestionListId,
    activeSuggestionId,
    isPathQueryActive,
    containerClassName,
    className,
    placeholderClassName,
    onChange,
    onRestoreCursor,
    onVisibleSelectionChange,
    onCommandKeyDown,
    onUndo,
    onPageScrollKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onCitationSubmitAndSend,
    onCitationDraftSave,
    onPaste,
    editorRef,
  } = props;
  // The setting toggles styling, not the engine: both modes are Tiptap.
  // Plain mode disables the mark extensions, so markers stay literal text.
  const contextActions = use(ComposerContextActionsContext);
  const modelEnvironmentId = contextActions.environmentId ?? "";
  const modelKeys = useAtomValue(modelMentionKeysAtom(modelEnvironmentId));
  const modelExists = useCallback(
    (instanceId: string, model: string) =>
      appAtomRegistry
        .get(modelMentionKeysAtom(modelEnvironmentId))
        .has(modelMentionKey(instanceId, model)),
    [modelEnvironmentId],
  );
  const richText = !literalText && (richTextEnabled ?? false);
  const clampEditorCursor = useCallback(
    (text: string, position: number) =>
      literalText
        ? Math.max(
            0,
            Math.min(text.length, Number.isFinite(position) ? Math.floor(position) : text.length),
          )
        : clampCollapsedComposerCursor(text, position),
    [literalText],
  );
  const expandEditorCursor = useCallback(
    (text: string, position: number) =>
      literalText ? position : expandCollapsedComposerCursor(text, position),
    [literalText],
  );
  // Counted on the text, as the composer does, not on the document: a name typed by hand
  // (`$HOME `, `@someone `) stays text in the editor, but the composer counts it as one chip.
  const collapseEditorCursor = useCallback(
    (text: string, position: number) => collapseExpandedComposerCursor(text, position, literalText),
    [literalText],
  );

  const readPersonalWords = useAtomCommand(serverEnvironment.getComposerPersonalWords, {
    reportFailure: false,
  });
  useEffect(() => {
    if (!autocorrectEnabled) return;
    // Start loading the corrector before the first word is finished.
    getComposerAutocorrector();
    const environmentId = contextActions.environmentId;
    if (!environmentId) return;
    refreshComposerPersonalWords(environmentId, (preview) =>
      readPersonalWords({ environmentId, input: preview ? { preview } : {} }).then((result) =>
        result._tag === "Success" ? result.value : undefined,
      ),
    );
  }, [autocorrectEnabled, contextActions.environmentId, readPersonalWords]);

  const onChangeRef = useRef(onChange);
  const onVisibleSelectionChangeRef = useRef(onVisibleSelectionChange);
  const onCommandKeyDownRef = useRef(onCommandKeyDown);
  const onUndoRef = useRef(onUndo);
  const isPathQueryActiveRef = useRef(isPathQueryActive);
  const buildFragmentRef = useRef(buildContextClipboardFragment);
  const importFragmentRef = useRef(importContextFragment);
  const skillsRef = useRef(skills);
  const latestValueRef = useRef(value);
  // The editor instance for callbacks created before it exists (paste).
  // Effects flush before any user interaction, so this is always set.
  const editorHolder = useRef<TiptapEditor | null>(null);
  const emojiKeyHandler = useRef<((event: KeyboardEvent) => boolean) | null>(null);
  const setEmojiKeyHandler = useCallback((handler: ((event: KeyboardEvent) => boolean) | null) => {
    emojiKeyHandler.current = handler;
  }, []);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  useEffect(() => {
    onVisibleSelectionChangeRef.current = onVisibleSelectionChange;
  }, [onVisibleSelectionChange]);
  useEffect(() => {
    onCommandKeyDownRef.current = onCommandKeyDown;
  }, [onCommandKeyDown]);
  useEffect(() => {
    onUndoRef.current = onUndo;
  }, [onUndo]);
  useEffect(() => {
    isPathQueryActiveRef.current = isPathQueryActive;
  }, [isPathQueryActive]);
  useEffect(() => {
    buildFragmentRef.current = buildContextClipboardFragment;
  }, [buildContextClipboardFragment]);
  useEffect(() => {
    importFragmentRef.current = importContextFragment;
  }, [importContextFragment]);
  useEffect(() => {
    skillsRef.current = skills;
  }, [skills]);
  useLayoutEffect(() => {
    latestValueRef.current = value;
  }, [value]);

  const skillLabelFor = useCallback((name: string): SkillMeta => {
    const normalized = name.startsWith("$") ? name.slice(1) : name;
    const skill = skillsRef.current.find((candidate) => candidate.name === normalized);
    if (!skill) {
      return { label: skillCommandLabel({ name: normalized }), description: null };
    }
    const shortDescription = skill.shortDescription?.trim();
    return {
      label: skillCommandLabel(skill),
      description: shortDescription || skill.description?.trim() || null,
    };
  }, []);

  const initialCursor = clampEditorCursor(value, cursor);
  const initialExpandedCursor = expandEditorCursor(value, initialCursor);
  const snapshotRef = useRef({
    value,
    cursor: initialCursor,
    expandedCursor: initialExpandedCursor,
    contextIds: literalText ? [] : collectInlineContextIds(value),
  });
  const selectionRangeRef = useRef({ start: initialExpandedCursor, end: initialExpandedCursor });
  const isApplyingControlledUpdateRef = useRef(false);
  const hasAppliedControlledSelectionRef = useRef(false);
  const suppressedByCompositionRef = useRef(false);
  // The message changed in another window while this box was not in use: the old caret means
  // nothing in the new text, so returning to the box goes on at its end.
  const caretIsOutdatedRef = useRef(false);
  // The message as the store has it while the box composes and cannot show it yet. Null: the box
  // shows the message. `placesCaret`: whoever changed it also chose where the caret goes.
  const waitingDraftRef = useRef<{ value: string; cursor: number; placesCaret: boolean } | null>(
    null,
  );
  const composedTextRef = useRef("");
  const pendingAccentRef = useRef(false);
  const compositionKeyRef = useRef<{ key: string; timeStamp: number } | null>(null);
  const settleTimerRef = useRef<number | undefined>(undefined);
  const [compositionSettledTick, setCompositionSettledTick] = useState(0);
  const citationRequestRef = useRef<ComposerCitationCommentRequest | null>(null);
  const [openCitation, setOpenCitation] = useState<OpenCitationComment | null>(null);
  // The open citation's unsaved comment, saved before a new value replaces the document.
  const citationDraftRef = useRef<{ key: string; comment: string } | null>(null);
  const [isEmpty, setIsEmpty] = useState(value.length === 0);

  const citationCommentActions = useMemo(
    () => ({
      openComment: openCitation,
      onOpenChange: (nodeKey: string, open: boolean) => {
        if (!open && citationDraftRef.current?.key === nodeKey) citationDraftRef.current = null;
        setOpenCitation((current) => {
          if (open) {
            if (current?.key === nodeKey) return current;
            return { key: nodeKey };
          }
          return current?.key === nodeKey ? null : current;
        });
      },
      onDraftChange: (nodeKey: string, comment: string) => {
        citationDraftRef.current = { key: nodeKey, comment };
      },
      onSubmitAndSend: onCitationSubmitAndSend ?? (() => {}),
    }),
    [onCitationSubmitAndSend, openCitation],
  );

  const handleEditorChange = useCallback(
    (updated: TiptapEditor) => {
      const map = serializeEditorDoc(updated.state.doc);
      // Literal answers hold no chips, so reference-shaped text is not a context.
      const contextIds = literalText ? [] : [...map.contextIds];
      const { from, to } = updated.state.selection;
      const fromFlat = pmToFlat(map, from);
      const toFlat = pmToFlat(map, to);
      const nextValue = map.value;
      const nextExpandedCursor = Math.max(
        0,
        Math.min(map.value.length, flatToMarkdown(map, fromFlat)),
      );
      const nextSelectionRange = {
        start: Math.min(nextExpandedCursor, flatToMarkdown(map, toFlat)),
        end: Math.max(nextExpandedCursor, flatToMarkdown(map, toFlat)),
      };
      const previousSelectionRange = selectionRangeRef.current;
      selectionRangeRef.current = nextSelectionRange;
      setIsEmpty(nextValue.length === 0);
      const previousSnapshot = snapshotRef.current;
      const isComposing = updated.view.composing;
      const compositionEndedWithSuppressedTrigger =
        !isComposing && suppressedByCompositionRef.current;
      const snapshotChanged = !(
        previousSnapshot.value === nextValue &&
        previousSnapshot.expandedCursor === nextExpandedCursor &&
        previousSnapshot.contextIds.length === contextIds.length &&
        previousSnapshot.contextIds.every((id, index) => id === contextIds[index])
      );
      if (isApplyingControlledUpdateRef.current) return;
      if (!snapshotChanged && !compositionEndedWithSuppressedTrigger) {
        if (didComposerSelectionChangeVisibly(previousSelectionRange, nextSelectionRange)) {
          onVisibleSelectionChangeRef.current?.();
        }
        return;
      }
      // A selection-only update while a newer prompt waits to be applied (a chip
      // was just inserted through the store) would report stale text and clobber
      // the prompt. Let the controlled rewrite land instead.
      if (previousSnapshot.value === nextValue && nextValue !== latestValueRef.current) {
        return;
      }
      suppressedByCompositionRef.current = isComposing;
      caretIsOutdatedRef.current = false;
      // Tiptap fires both onUpdate and onSelectionUpdate for one edit; clamp after deduping.
      const nextCursor = collapseEditorCursor(nextValue, nextExpandedCursor);
      snapshotRef.current = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        contextIds,
      };
      // A fence holds no chips, so nothing in it should summon the mention or
      // command menu: `@` in code is a decorator, not a file. Suppressing the
      // trigger here also keeps the store from inserting a link the block can
      // only show as literal text, which the store would then count as a chip.
      const inCodeBlock = updated.state.selection.$from.parent.type.spec.code === true;
      // Counted on the document here: next to a chip there is no menu, next to a name typed by
      // hand there is.
      const documentCursor = clampEditorCursor(nextValue, flatToCollapsed(map, fromFlat));
      const suppressTrigger =
        literalText ||
        inCodeBlock ||
        isComposing ||
        isCollapsedCursorAdjacentToInlineToken(nextValue, documentCursor, "left") ||
        isCollapsedCursorAdjacentToInlineToken(nextValue, documentCursor, "right");
      const waiting = waitingDraftRef.current;
      if (!waiting) {
        onChangeRef.current(nextValue, nextCursor, nextExpandedCursor, suppressTrigger, contextIds);
        return;
      }
      const draft = carryDraftEdit(
        previousSnapshot.value,
        nextValue,
        waiting.value,
        composedTextRef.current,
      );
      const draftExpandedCursor = carryDraftPosition(
        nextValue,
        draft,
        nextExpandedCursor,
        composedTextRef.current,
      );
      const draftCursor = collapseEditorCursor(draft, draftExpandedCursor);
      waitingDraftRef.current =
        draft === nextValue ? null : { value: draft, cursor: draftCursor, placesCaret: false };
      onChangeRef.current(
        draft,
        draftCursor,
        draftExpandedCursor,
        true,
        literalText ? [] : collectInlineContextIds(draft),
      );
    },
    [clampEditorCursor, collapseEditorCursor, literalText],
  );

  const editorAttributes = useMemo(
    () => ({
      class: cn(
        "composer-tiptap -m-1 block max-h-[min(13rem,max(2.5rem,calc(var(--chat-canvas-height,100dvh)_-_8rem)))] min-h-[min(4.875rem,max(2.5rem,calc(var(--chat-canvas-height,100dvh)_-_8rem)))] overflow-y-auto p-1 whitespace-pre-wrap wrap-break-word bg-transparent leading-relaxed text-foreground focus:outline-none data-idle-caret:[caret-animation:manual]",
        !literalText && "pe-8",
        className,
      ),
      "data-testid": "composer-editor",
      "data-composer-rich-text": richText ? "true" : "false",
      autocomplete: "off",
      "data-1p-ignore": "",
      "data-bwignore": "",
      "data-lpignore": "true",
      "data-form-type": "other",
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": ariaLabel,
      ...(ariaDescribedBy ? { "aria-describedby": ariaDescribedBy } : {}),
      ...(disabled ? { "aria-readonly": "true" } : {}),
      ...(!disabled && suggestionListId
        ? {
            "aria-autocomplete": "list",
            "aria-haspopup": "listbox",
            ...(activeSuggestionId
              ? {
                  "aria-controls": suggestionListId,
                  "aria-activedescendant": activeSuggestionId,
                }
              : {}),
          }
        : {}),
      "aria-placeholder": placeholder,
    }),
    [
      activeSuggestionId,
      ariaLabel,
      ariaDescribedBy,
      className,
      disabled,
      literalText,
      placeholder,
      richText,
      suggestionListId,
    ],
  );

  /**
   * Pastes the clipboard's text at the selection, with `references` (the files that came with it) as
   * chips behind it: one edit, so one undo takes back both.
   */
  const pasteText = (
    view: EditorView,
    clipboardData: Pick<DataTransfer, "getData">,
    references: ReadonlyArray<ComposerInlineReference> = [],
    finish: (tr: Transaction) => Transaction = keepTransaction,
  ): boolean => {
    const inCode = isInCodeBlock(view) || inlineCodeMarksAtSelection(view) !== null;
    const pastedText =
      literalText || inCode
        ? readPastedLiteralText(clipboardData)
        : readPastedPlainText(clipboardData);
    if (!pastedText) return false;
    // A fence takes the clipboard verbatim. Running the markdown path
    // here would split the block on newlines, nest a pasted fence and
    // build chips the code block's schema cannot hold anyway.
    if (isInCodeBlock(view)) {
      const { from, to } = view.state.selection;
      const code = [pastedText, ...references.map(formatInlineContextReference)].join(" ");
      const tr = markAsClipboardEdit(view.state.tr.insertText(code, from, to), "paste");
      view.dispatch(finish(tr).scrollIntoView());
      return true;
    }
    const inlineCodeMarks =
      references.length === 0 && !pastedText.includes("`")
        ? inlineCodeMarksAtSelection(view)
        : null;
    if (inlineCodeMarks !== null) {
      const text = pastedText.replace(/\r\n?|\n/g, " ");
      const { from, to } = view.state.selection;
      view.dispatch(
        markAsClipboardEdit(
          view.state.tr.replaceWith(from, to, view.state.schema.text(text, inlineCodeMarks)),
          "paste",
        ).scrollIntoView(),
      );
      return true;
    }
    const importFragment = importFragmentRef.current;
    let text =
      !literalText && importFragment
        ? importPastedComposerText(clipboardData, importFragment)
        : pastedText;
    if (references.length > 0) {
      text = text.trimEnd();
      const end = { start: text.length, end: text.length };
      text += inlineContextReferenceReplacement(text, end, references).text;
      // The chip brings its own space, so one that is there already is enough.
      if (view.state.selection.$to.nodeAfter?.text?.startsWith(" ")) text = text.slice(0, -1);
    }
    // Complete chips at paste boundaries just as autocomplete does.
    const tokens = literalText ? [] : collectComposerPromptInlineTokens(`${text}\n`);
    const lastToken = tokens.at(-1);
    if (
      (lastToken?.type === "mention" ||
        lastToken?.type === "skill" ||
        lastToken?.type === "model" ||
        lastToken?.type === "github-link") &&
      lastToken.end === text.length
    ) {
      text += " ";
    }
    if (
      (tokens[0]?.type === "mention" ||
        tokens[0]?.type === "skill" ||
        tokens[0]?.type === "model" ||
        tokens[0]?.type === "github-link") &&
      tokens[0].start === 0
    ) {
      const map = serializeEditorDoc(view.state.doc);
      const offset = flatToMarkdown(map, pmToFlat(map, view.state.selection.from));
      if (offset > 0 && !/\s/.test(map.value[offset - 1]!)) text = ` ${text}`;
    }
    const { $from } = view.state.selection;
    const lineBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, "\uFFFC");
    const literalLength = literalText
      ? 0
      : pastedPathQueryLength(lineBefore, text, isPathQueryActiveRef.current?.());
    const editorInstance = editorHolder.current;
    if (editorInstance) {
      // A list or quote cannot hold blocks. A single fenced block goes
      // outside it, other pasted lines keep just their inline formatting.
      const $paste = view.state.selection.$from;
      const nested = ["listItem", "taskItem", "blockquote"].some((name) =>
        hasAncestor($paste, name),
      );
      insertMarkdownParagraphs(
        text,
        skillLabelFor,
        { styling: richText, blocks: !nested, literalText, literalLength, modelExists },
        (content) => {
          // Tagged on the same transaction insertContent builds, so the
          // paste is one undo step of its own.
          editorInstance
            .chain()
            .command(({ tr }) => {
              markAsClipboardEdit(tr, "paste");
              return true;
            })
            .command(({ tr, commands }) => {
              const nodes = Array.isArray(content)
                ? content.map((json) => tr.doc.type.schema.nodeFromJSON(json))
                : [];
              if (nested && nodes.length === 1 && nodes[0]?.type.name === "codeBlock") {
                const block = nodes[0];
                tr.deleteSelection();
                const { $from, from } = tr.selection;
                if ($from.depth < 2) return commands.insertContent(content);
                if ($from.depth <= 3 && !$from.parentOffset && $from.parent.content.size) {
                  // Before the text, leave the original list marker on that text.
                  tr.insert($from.before($from.index(1) === 0 ? 1 : 2), block);
                } else {
                  // Split out of the list or quote. Any remaining text and the caret
                  // belong in a paragraph just below the closing fence.
                  const line = tr.doc.type.schema.nodes.paragraph!.create();
                  tr.replace(from, from, new Slice(Fragment.from([block, line]), 0, 1));
                  tr.setSelection(
                    TextSelection.create(tr.doc, from + $from.depth + block.nodeSize + 1),
                  );
                }
                return true;
              }
              const lineIsEmpty =
                tr.selection.$from.parent.content.size === 0 &&
                tr.selection.$to.parent.content.size === 0;
              if (lineIsEmpty || nodes.length < 2 || !nodes.every((node) => node.isBlock)) {
                return commands.insertContent(content);
              }
              // Plain first and last lines join the text around the caret, as in any text field.
              // A list, fence or heading keeps a line of its own.
              const open = (node: ProseMirrorNode) => (node.type.name === "paragraph" ? 1 : 0);
              tr.replaceSelection(
                new Slice(Fragment.from(nodes), open(nodes[0]!), open(nodes.at(-1)!)),
              );
              return true;
            })
            .command(({ tr }) => {
              // A paste ending in a rule leaves the rule selected, and
              // the next keystroke would replace it. The caret goes to
              // the line after it, which is added when there is none.
              const { selection } = tr;
              if (!(selection instanceof NodeSelection) || !selection.node.isBlock) {
                return true;
              }
              if (!tr.doc.resolve(selection.to).nodeAfter?.isTextblock) {
                tr.insert(selection.to, tr.doc.type.schema.nodes.paragraph!.create());
              }
              tr.setSelection(TextSelection.create(tr.doc, selection.to + 1));
              return true;
            })
            .command(({ tr }) => {
              finish(tr);
              return true;
            })
            .run();
        },
      );
      scrollTiptapCaretIntoView(editorInstance);
    }
    return true;
  };

  const pasteTextRef = useRef(pasteText);
  useLayoutEffect(() => {
    pasteTextRef.current = pasteText;
  });

  // Survives an <Activity> hide, so a kept chat's composer keeps its undo history.
  const editor = useKeptEditor({
    injectCSS: !props.disableInjectedStyles,
    // `handlePaste` owns markdown and code-span pasting; Tiptap's own paste rules would re-parse
    // pasted text inside inline code on every transaction tagged with `uiEvent: "paste"`.
    enablePasteRules: false,
    extensions: [
      ComposerStarterKit.configure({
        blockquote: false,
        bulletList: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        listItem: false,
        link: false,
        orderedList: false,
        underline: false,
        dropcursor: false,
        gapcursor: false,
        trailingNode: false,
        code: false,
        // The list extensions handle Backspace and Delete themselves.
        listKeymap: false,
        undoRedo: { newGroupDelay: COMPOSER_UNDO_GROUP_DELAY },
        // Plain mode has no marks: typed markers stay literal characters.
        ...(richText ? {} : { bold: false, italic: false, strike: false }),
      }),
      ComposerUndoGroupingExtension,
      ComposerAutocorrectExtension.configure({
        getCorrector: getComposerAutocorrector,
        onWordLearned: rememberLearnedWord,
      }),
      ComposerMentionExtension,
      ComposerSkillExtension,
      ComposerModelExtension,
      ComposerModelMentionsExtension,
      ComposerCitationExtension,
      ComposerContextReferenceExtension,
      ...(!literalText ? [ComposerGithubLinkExtension] : []),
      ComposerMarkersExtension,
      ComposerReadingDirectionExtension,
      ...(richText
        ? [
            ComposerBoldSelectionOnlyExtension,
            ComposerUnderscoreExtension,
            ComposerCodeExtension,
            ComposerCodeBlockExtension.extend({
              addNodeView() {
                return ReactNodeViewRenderer(ComposerCodeBlockNodeView, {
                  // The header holds the language picker. Tiptap only shields
                  // events aimed at the button element itself, so a click on
                  // its icon or label would reach ProseMirror and move the
                  // selection; keep every header event away from the editor.
                  stopEvent: ({ event }) =>
                    event.target instanceof Element &&
                    event.target.closest(".chat-markdown-codeblock-header") !== null,
                });
              },
              // Tiptap's own ``` + space rule would open a fence inside a
              // list item or quote, where the serializer has no line for
              // it. Enter on a fence line covers the gesture at top level.
              addInputRules() {
                return [];
              },
            }),
            composerCodeBlockHighlight({
              resolveTheme: () =>
                resolveDiffThemeName(
                  document.documentElement.classList.contains("dark") ? "dark" : "light",
                ),
            }),
            ...ComposerBlockExtensions.map((extension) =>
              extension.name === "blockquote"
                ? extension.extend({
                    addInputRules() {
                      return [blockquoteInputRule];
                    },
                  })
                : extension.name === "horizontalRule"
                  ? extension.extend({
                      addInputRules() {
                        return [horizontalRuleInputRule];
                      },
                    })
                  : extension.name === "heading"
                    ? extension.extend({
                        addInputRules() {
                          return [headingInputRule];
                        },
                      })
                    : extension,
            ),
            ...composerListExtensions(),
          ]
        : []),
    ],
    editable: !disabled,
    editorProps: {
      attributes: editorAttributes,
      handleDOMEvents: {
        // Chromium shares one document undo stack across inputs, so undoing past another field's
        // edits can fire historyUndo/historyRedo on an unfocused composer.
        beforeinput: (view, event) => {
          // After leaving the Mac accent picker by switching windows, Chromium can
          // insert a dead accent and the literal key that finished it in one edit.
          const confirmation = compositionKeyRef.current;
          if (
            confirmation &&
            event.inputType === "insertText" &&
            event.data?.length === 2 &&
            event.data[1] === (confirmation.key === "Escape" ? "\u001b" : "\r") &&
            event.cancelable &&
            view.editable
          ) {
            event.preventDefault();
            view.dispatch(view.state.tr.insertText(event.data.slice(0, -1)).scrollIntoView());
            return true;
          }
          // Undo out of the menu bar comes without a key.
          if (event.inputType === "historyUndo" && view.hasFocus() && onUndoRef.current?.()) {
            event.preventDefault();
            return true;
          }
          if (
            (event.inputType === "historyUndo" || event.inputType === "historyRedo") &&
            !view.hasFocus()
          ) {
            event.preventDefault();
            return true;
          }
          return false;
        },
        // On macOS, Return or Escape after a dead key can arrive twice, even with a
        // keyup in between. Chromium reuses the native timestamp for the second
        // keydown. A separate press, however fast, has its own timestamp.
        keydown: (_view, event) => {
          const previous = compositionKeyRef.current;
          compositionKeyRef.current = null;
          if (event.key !== "Enter" && event.key !== "Escape") return false;
          if (event.isComposing || event.keyCode === 229) {
            if (isMacPlatform(navigator.platform)) {
              compositionKeyRef.current = { key: event.key, timeStamp: event.timeStamp };
            }
            // ProseMirror skips handleKeyDown while composing. Keep Escape out of dialogs.
            event.stopPropagation();
          } else if (previous?.key === event.key && previous.timeStamp === event.timeStamp) {
            event.preventDefault();
            event.stopPropagation();
            return true;
          }
          return false;
        },
      },
      // A click opens a chip: the picture, the file, the page. Left selected, the chip would
      // give way to the next letter typed after a look at it, so the caret goes behind it.
      handleClickOn: (view, _pos, node, nodePos, event, direct) => {
        if (
          !direct ||
          event.button !== 0 ||
          !view.editable ||
          !node.isInline ||
          !NodeSelection.isSelectable(node)
        ) {
          return false;
        }
        const { doc, tr } = view.state;
        view.dispatch(tr.setSelection(TextSelection.create(doc, nodePos + node.nodeSize)));
        view.focus();
        return true;
      },
      handleKeyDown: (view, event) => {
        // A confirmation key can arrive just after compositionend with only 229 left.
        // Let the input method finish before any menu or caret shortcut handles it.
        if (event.isComposing || event.keyCode === 229) {
          if (event.key !== "Enter") return false;
          event.stopPropagation();
          return true;
        }
        if (emojiKeyHandler.current?.(event)) {
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
        // ProseMirror blocks the browser's undo by key code, with or without an edit to undo.
        if (
          event.keyCode === 90 &&
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          !event.altKey
        ) {
          if (onUndoRef.current?.()) {
            event.preventDefault();
            event.stopPropagation();
            return true;
          }
          if (undoDepth(view.state) === 0) markUnusedComposerUndo(event);
        }
        if (
          isMacPlatform(navigator.platform) &&
          (event.key === "Home" || event.key === "End") &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey
        ) {
          const selection = window.getSelection();
          if (
            selection?.anchorNode &&
            view.dom.contains(selection.anchorNode) &&
            typeof selection.modify === "function"
          ) {
            event.preventDefault();
            event.stopPropagation();
            selection.modify(
              event.shiftKey ? "extend" : "move",
              event.key === "Home" ? "backward" : "forward",
              "lineboundary",
            );
            if (selection.anchorNode && selection.focusNode) {
              view.dispatch(
                view.state.tr
                  .setSelection(
                    TextSelection.create(
                      view.state.doc,
                      view.posAtDOM(selection.anchorNode, selection.anchorOffset),
                      view.posAtDOM(selection.focusNode, selection.focusOffset),
                    ),
                  )
                  .scrollIntoView(),
              );
            }
            return true;
          }
        }
        if (
          ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) &&
          !event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          view.state.selection.empty
        ) {
          const { $from } = view.state.selection;
          const direction = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
          const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
          // At the document's ends, native Up/Down can cross a marker without
          // changing the document position. Record the stop so DOM selection
          // synchronization does not put the caret back inside the styling.
          const atDocumentEdge =
            $from.pos ===
            (direction === -1
              ? TextSelection.atStart(view.state.doc).from
              : TextSelection.atEnd(view.state.doc).to);
          // Take the other stop of a styled edge before skipping a chip, so
          // the plain stop between styled text and a chip stays reachable.
          const step =
            horizontal || atDocumentEdge ? stepCaretAcrossStyledEdge(view.state, direction) : null;
          if (step) {
            event.preventDefault();
            event.stopPropagation();
            view.dispatch(step);
            return true;
          }
          const adjacent = direction === -1 ? $from.nodeBefore : $from.nodeAfter;
          if (horizontal && adjacent?.type.name.startsWith("composer-")) {
            event.preventDefault();
            event.stopPropagation();
            view.dispatch(
              view.state.tr
                .setSelection(
                  TextSelection.create(view.state.doc, $from.pos + direction * adjacent.nodeSize),
                )
                .scrollIntoView(),
            );
            return true;
          }
        }
        // Shift+Tab from just after a citation reaches its comment button, which
        // native tab order skips because the chip lives inside the editor.
        if (
          event.key === "Tab" &&
          event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          view.state.selection.empty
        ) {
          const { $from } = view.state.selection;
          const citation = $from.nodeBefore;
          if (citation?.type.name === "composer-citation") {
            const chip = view.nodeDOM($from.pos - citation.nodeSize);
            const commentButton =
              chip instanceof HTMLElement
                ? chip.querySelector<HTMLElement>("[data-citation-comment-trigger]")
                : null;
            if (commentButton) {
              event.preventDefault();
              event.stopPropagation();
              commentButton.focus();
              return true;
            }
          }
        }
        // Enter on a focused task checkbox must not send the prompt (or
        // split anything): Space toggles it, Enter does nothing.
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          return true;
        }
        // Inside a fence Tab belongs to the code, not to the composer's
        // focus order or its autocomplete.
        if (
          event.key === "Tab" &&
          !event.metaKey &&
          !event.ctrlKey &&
          selectionInOneCodeBlock(view.state)
        ) {
          event.preventDefault();
          event.stopPropagation();
          return indentCodeBlock(view.state, event.shiftKey ? "out" : "in", (tr) =>
            view.dispatch(tr),
          );
        }
        // A fence is multi-line by definition, so Enter and Shift+Enter
        // belong to the code rather than to sending or splitting: inside a
        // block they make a line (a generic split would cut the fence in
        // two), and on a line that is only an opening fence they open the
        // block. Sending from inside a fence is still Cmd/Ctrl+Enter, which
        // falls through.
        if (event.key === "Enter" && richText && !event.metaKey && !event.ctrlKey) {
          if (selectionInOneCodeBlock(view.state)) {
            event.preventDefault();
            event.stopPropagation();
            const dispatch = (tr: typeof view.state.tr) => view.dispatch(tr.scrollIntoView());
            return (
              exitCodeBlockOnClosingFence(view.state, dispatch) ||
              exitCodeBlockOnTrailingBlankLines(view) ||
              indentedNewlineInCodeBlock(view.state, dispatch) ||
              newlineInCode(view.state, dispatch)
            );
          }
          if (convertCodeFenceOnEnter(view.state, (tr) => view.dispatch(tr))) {
            event.preventDefault();
            event.stopPropagation();
            return true;
          }
        }
        const handler = onCommandKeyDownRef.current;
        if (event.key === "Enter") {
          const instance = editorHolder.current;
          const isTaskItem = richText && (instance?.isActive("taskItem") ?? false);
          const isListItem = richText && (instance?.isActive("listItem") ?? false);
          const handled = handler?.("Enter", event, isTaskItem || isListItem) ?? false;
          if (handled) {
            event.preventDefault();
            event.stopPropagation();
            return true;
          }
          event.preventDefault();
          if ((isTaskItem || isListItem) && instance && splitOrLiftListItem(instance)) {
            return true;
          }
          if (
            richText &&
            instance &&
            hasAncestor(view.state.selection.$from, "blockquote") &&
            view.state.selection.$from.parent.content.size === 0 &&
            instance.commands.lift("blockquote")
          ) {
            return true;
          }
          // Split the paragraph so a single newline visibly advances the caret.
          return splitBlockKeepMarks(view.state, (tr) => {
            // The split is programmatic, so the browser won't follow the
            // caret into view on its own.
            view.dispatch(tr.scrollIntoView());
          });
        }
        if (!handler) return false;
        const handled = handler(event.key, event);
        if (handled) {
          event.preventDefault();
          event.stopPropagation();
        }
        return handled;
      },
      handleTextInput: (view, selectedFrom, selectedTo, text) => {
        if (literalText || text.length !== 1) return false;
        const closer = SURROUND_CLOSE[text];
        if (!closer || selectedFrom === selectedTo) return false;
        // Select All starts before the first line and ends after the last one, where a bracket
        // would get a line of its own.
        const { doc } = view.state;
        const inText = TextSelection.between(doc.resolve(selectedFrom), doc.resolve(selectedTo));
        if (!(inText instanceof TextSelection) || inText.empty) return false;
        const { from, to } = inText;
        // Never wrap chips or other atoms, and never wrap styled text: the
        // default replace keeps marks intact, wrapping would drop them.
        let touchesSpecial = false;
        view.state.doc.nodesBetween(from, to, (node) => {
          if (
            (node.isAtom && node.isInline && !node.isText) ||
            (node.isText && node.marks.length > 0)
          ) {
            touchesSpecial = true;
            return false;
          }
          return true;
        });
        if (touchesSpecial) return false;
        const map = serializeEditorDoc(view.state.doc);
        const startMd = flatToMarkdown(map, pmToFlat(map, from));
        const endMd = flatToMarkdown(map, pmToFlat(map, to));
        if (selectionTouchesMentionBoundary(map.value, startMd, endMd)) return false;
        const tr = view.state.tr.insertText(closer, to).insertText(text, from);
        tr.setSelection(TextSelection.create(tr.doc, from + text.length, to + text.length));
        view.dispatch(tr);
        return true;
      },
      handlePaste: (view, event) => {
        const clipboardData = event.clipboardData;
        if (event.defaultPrevented || !clipboardData || !pasteText(view, clipboardData)) {
          return false;
        }
        event.preventDefault();
        return true;
      },
    },
    onTransaction: ({ transaction }) => {
      for (const step of transaction.steps) {
        // A paste has already added its pictures. A removal starts here, as do undo and redo.
        if (step instanceof AttachmentStep && (step.remove || isHistoryTransaction(transaction))) {
          props.onAttachmentHistory?.(step);
        }
      }
    },
    onUpdate: ({ editor: updated }) => {
      handleEditorChange(updated);
    },
    onSelectionUpdate: ({ editor: updated }) => {
      handleEditorChange(updated);
    },
  });

  // Read at every finished word, so the setting applies without remounting.
  useEffect(() => {
    setComposerAutocorrectEnabled(editor, autocorrectEnabled);
  }, [editor, autocorrectEnabled]);

  const { hadFocusRef, historyKey, mountedEditorRef } = props;
  useInsertionEffect(() => {
    mountedEditorRef.current = editor;
    return () => {
      if (mountedEditorRef.current === editor) mountedEditorRef.current = null;
    };
  }, [editor, mountedEditorRef]);
  // Activity hides leave the editor mounted. Only eviction needs a snapshot.
  useInsertionEffect(() => {
    if (!historyKey) return;
    return () => saveComposerHistory(historyKey, editor.state);
  }, [editor, historyKey]);
  useInsertionEffect(
    () => () => {
      hadFocusRef.current = editor.view.hasFocus();
    },
    [editor, hadFocusRef],
  );

  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [disabled, editor]);

  useEffect(() => {
    editorHolder.current = editor;
  }, [editor]);

  useEffect(() => {
    if (editor) return installSteadyIdleCaret(editor);
  }, [editor]);

  // The one place that decides when a composition is over: the box then shows a message that changed
  // meanwhile, and the menus read the text again. A composition can end without `compositionend`
  // (a click ends ProseMirror's), so a waiting message asks again instead of trusting the event.
  // The pause lets an input method that goes on with the next syllable do so undisturbed.
  const settleAfterComposition = useCallback(() => {
    const settle = () => {
      if (editor.isDestroyed || pendingAccentRef.current) return;
      if (editor.view.composing) {
        if (waitingDraftRef.current) settleTimerRef.current = window.setTimeout(settle, 50);
        return;
      }
      if (suppressedByCompositionRef.current) handleEditorChange(editor);
      if (waitingDraftRef.current) setCompositionSettledTick((tick) => tick + 1);
    };
    window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(settle, 50);
  }, [editor, handleEditorChange]);
  useEffect(() => {
    const dom = mountedEditorDom(editor);
    const onComposed = (event: CompositionEvent) => {
      composedTextRef.current = event.data;
    };
    dom.addEventListener("compositionstart", onComposed);
    dom.addEventListener("compositionupdate", onComposed);
    dom.addEventListener("compositionend", onComposed);
    dom.addEventListener("compositionend", settleAfterComposition);
    return () => {
      window.clearTimeout(settleTimerRef.current);
      dom.removeEventListener("compositionstart", onComposed);
      dom.removeEventListener("compositionupdate", onComposed);
      dom.removeEventListener("compositionend", onComposed);
      dom.removeEventListener("compositionend", settleAfterComposition);
    };
  }, [editor, settleAfterComposition]);
  // The Mac accent picker and sometimes a dead key have no marked composition.
  // Choosing by number or click replaces the original range, even if the caret has moved.
  // A real key repeat produces input right away. The picker can outlive keyup.
  useEffect(() => {
    if (!isMacPlatform(navigator.platform)) return;
    const dom = mountedEditorDom(editor);
    const finish = () => {
      if (!pendingAccentRef.current) return;
      pendingAccentRef.current = false;
      if (waitingDraftRef.current) settleAfterComposition();
    };
    const onKey = (event: KeyboardEvent) => {
      const heldLetter =
        event.repeat &&
        !event.metaKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.isComposing &&
        // These have no accents in any layout, so there is no picker for Return to close.
        /^(?![bfjmpqvx])\p{L}$/iu.test(event.key) &&
        editor.state.selection.$from.nodeBefore?.text?.endsWith(event.key);
      if (heldLetter || (event.key === "Dead" && event.keyCode !== 229)) {
        pendingAccentRef.current = true;
        composedTextRef.current = "";
        return;
      }
      if (!pendingAccentRef.current) return;
      // These move through the picker, which stays open.
      if (/^(?:ArrowLeft|ArrowRight|Shift)$/.test(event.key) && !event.metaKey && !event.altKey)
        return;
      finish();
      if (event.keyCode !== 229 && (event.key === "Enter" || event.key === "Escape")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    dom.addEventListener("keydown", onKey, options);
    for (const type of ["input", "compositionstart", "pointerdown", "blur"]) {
      dom.addEventListener(type, finish, options);
    }
    return () => {
      controller.abort();
      pendingAccentRef.current = false;
    };
  }, [editor, settleAfterComposition]);

  // Tiptap forwards option changes to the view from a passive effect, so a
  // class change here would reach the ProseMirror element one tick after
  // React commits. The chat composer measures its resting and expanded
  // geometry in layout effects that run first, and it clamps the prompt
  // through `className`, so the attributes are pushed to the view here for
  // those measurements to see the layout they are about to reserve for.
  useLayoutEffect(() => {
    if (!editor?.isInitialized) return;
    editor.view.setProps({ attributes: editorAttributes });
  }, [editor, editorAttributes]);

  const readSnapshot = useCallback(() => {
    const snapshot = snapshotRef.current;
    if (!editor) return snapshot;
    const map = serializeEditorDoc(editor.state.doc);
    const { from, to } = editor.state.selection;
    const fromFlat = pmToFlat(map, from);
    const expandedCursor = Math.max(0, Math.min(map.value.length, flatToMarkdown(map, fromFlat)));
    const next: typeof snapshot = {
      value: map.value,
      cursor: collapseEditorCursor(map.value, expandedCursor),
      expandedCursor,
      contextIds: literalText ? [] : [...map.contextIds],
    };
    const toFlat = pmToFlat(map, to);
    selectionRangeRef.current = {
      start: Math.min(next.expandedCursor, flatToMarkdown(map, toFlat)),
      end: Math.max(next.expandedCursor, flatToMarkdown(map, toFlat)),
    };
    snapshotRef.current = next;
    return next;
  }, [collapseEditorCursor, editor, literalText]);

  // A question or approval swaps the controlled value while a citation comment
  // is open. Its node view unmounts with the old document, so save the comment
  // the way dismissing the popover would, and hand the saved value back.
  const saveCitationDraft = useEffectEvent((current: TiptapEditor, replacedValue: string) => {
    const draft = citationDraftRef.current;
    citationDraftRef.current = null;
    if (!draft || !onCitationDraftSave) return;
    const [target] = findChildren(
      current.state.doc,
      (node) => node.type.name === "composer-citation" && node.attrs.citeKey === draft.key,
    );
    if (!target) return;
    const { node, pos } = target;
    const citation = node.attrs.citation as AssistantCitation;
    const dismissal = resolveAssistantCitationCommentDismissal({
      reason: "none",
      draft: draft.comment,
      savedComment: citation.comment,
    });
    if (dismissal.kind === "keep-open") {
      // Too long for a comment: its words go on behind the quote, as text of the message.
      const { value, runs } = serializeEditorDoc(current.state.doc);
      const chip = runs.find((run) => run.kind === "token" && run.pmPos === pos);
      const at = chip === undefined ? value.length : chip.mdStart + chip.mdLen;
      onCitationDraftSave(
        replacedValue,
        `${value.slice(0, at)} ${draft.comment.trim()}${value.slice(at)}`,
      );
      return;
    }
    if (dismissal.kind !== "commit") return;
    const next = withAssistantCitationComment(citation, dismissal.comment);
    current.view.dispatch(
      current.state.tr
        .setNodeMarkup(pos, undefined, {
          ...node.attrs,
          citation: next,
          source: serializeAssistantCitation(next),
        })
        .setMeta("addToHistory", false),
    );
    onCitationDraftSave(replacedValue, serializeEditorDoc(current.state.doc).value);
  });

  // Before a new value below: a new chat can move to a computer with other models.
  useLayoutEffect(() => {
    setComposerModelExists(editor, modelExists);
  }, [editor, modelExists]);

  // Controlled value/cursor from the store (history recall, chip insertion…).
  useLayoutEffect(() => {
    if (!editor) return;
    const initialSelection = !hasAppliedControlledSelectionRef.current;
    hasAppliedControlledSelectionRef.current = true;
    const normalizedCursor = clampEditorCursor(value, cursor);
    const previousSnapshot = snapshotRef.current;
    const waiting = waitingDraftRef.current;
    if (previousSnapshot.value === value) waitingDraftRef.current = null;
    if (
      !initialSelection &&
      previousSnapshot.value === value &&
      previousSnapshot.cursor === normalizedCursor
    ) {
      return;
    }
    if (
      !initialSelection &&
      previousSnapshot.value !== value &&
      (editor.view.composing || pendingAccentRef.current)
    ) {
      if (waiting?.value !== value || waiting.cursor !== normalizedCursor) {
        waitingDraftRef.current = {
          value,
          cursor: normalizedCursor,
          placesCaret: normalizedCursor !== (waiting ?? previousSnapshot).cursor,
        };
      }
      settleAfterComposition();
      return;
    }
    waitingDraftRef.current = null;
    const normalizedExpandedCursor =
      waiting === null || waiting.placesCaret || waiting.value !== value
        ? expandEditorCursor(value, normalizedCursor)
        : carryDraftPosition(
            previousSnapshot.value,
            value,
            readSnapshot().expandedCursor,
            composedTextRef.current,
          );
    const appliedCursor = collapseEditorCursor(value, normalizedExpandedCursor);
    snapshotRef.current = {
      value,
      cursor: appliedCursor,
      expandedCursor: normalizedExpandedCursor,
      contextIds: collectInlineContextIds(value),
    };
    selectionRangeRef.current = {
      start: normalizedExpandedCursor,
      end: normalizedExpandedCursor,
    };
    setIsEmpty(value.length === 0);
    const rootElement = mountedEditorDom(editor);
    const isFocused = Boolean(rootElement && document.activeElement === rootElement);
    caretIsOutdatedRef.current =
      !initialSelection &&
      !isFocused &&
      waiting === null &&
      previousSnapshot.value !== value &&
      previousSnapshot.cursor === cursor;
    if (!initialSelection && previousSnapshot.value === value && !isFocused) return;

    isApplyingControlledUpdateRef.current = true;
    const pendingCitation =
      citationRequestRef.current?.value === value ? citationRequestRef.current : null;
    let resumeSelection = false;
    if (initialSelection) {
      const initial = value.length
        ? EditorState.create({
            doc: editor.schema.nodeFromJSON(
              buildDocJson(value, skillLabelFor, { styling: richText, literalText, modelExists }),
            ),
            plugins: editor.state.plugins,
          })
        : editor.state;
      const restored = historyKey ? restoreComposerHistory(historyKey, initial) : initial;
      if (restored !== editor.state) editor.view.updateState(restored);
      // The parent starts at the end of a draft. A matching undo history has the
      // actual selection, unless the parent asked to place the caret elsewhere.
      resumeSelection =
        restored !== initial && normalizedExpandedCursor === value.length && !pendingCitation;
    } else if (previousSnapshot.value !== value) {
      saveCitationDraft(editor, previousSnapshot.value);
      editor.commands.setContent(
        buildDocJson(value, skillLabelFor, { styling: richText, literalText, modelExists }),
        {
          emitUpdate: false,
        },
      );
    }
    const map = serializeEditorDoc(editor.state.doc);
    if (resumeSelection) {
      const saved = readSnapshot();
      if (saved.cursor !== normalizedCursor) onRestoreCursor?.(saved.cursor);
    } else {
      const flat = markdownToFlat(map, normalizedExpandedCursor);
      editor.commands.setTextSelection(flatToPm(map, flat));
    }
    if (isFocused) scrollTiptapCaretIntoView(editor);
    if (pendingCitation) {
      citationRequestRef.current = null;
      const target = map.runs.find(
        (run) =>
          run.kind === "token" &&
          run.nodeName === "composer-citation" &&
          run.mdStart === pendingCitation.citationStart,
      );
      if (target) {
        const node = editor.state.doc.nodeAt(target.pmPos);
        const citeKey = (node?.attrs as { citeKey?: string } | undefined)?.citeKey;
        if (citeKey) {
          setOpenCitation({
            key: citeKey,
            sourceAnchor: pendingCitation.sourceAnchor,
            removeOnCancel: pendingCitation.insertedSpaces,
          });
        }
      }
    }
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
    if (waiting !== null && appliedCursor !== normalizedCursor) {
      onChangeRef.current(
        value,
        appliedCursor,
        normalizedExpandedCursor,
        true,
        literalText ? [] : collectInlineContextIds(value),
      );
    }
  }, [
    clampEditorCursor,
    collapseEditorCursor,
    compositionSettledTick,
    cursor,
    editor,
    expandEditorCursor,
    historyKey,
    literalText,
    onRestoreCursor,
    readSnapshot,
    richText,
    settleAfterComposition,
    skillLabelFor,
    modelExists,
    value,
  ]);

  // A question from the agent swaps the message for its answer, in a new editor. Someone who is
  // typing right then goes on in that one, where their caret was.
  useLayoutEffect(() => {
    if (!hadFocusRef.current) return;
    hadFocusRef.current = false;
    // Unless something else took the focus meanwhile.
    if (document.activeElement === document.body) editor.view.focus();
  }, [editor, hadFocusRef]);

  // Reconcile catalog changes without rebuilding open citation node views.
  useEffect(() => {
    if (!editor || literalText) return;
    const tr = modelMentionTransaction(editor.state, (instanceId, model) =>
      modelKeys.has(modelMentionKey(instanceId, model)),
    );
    if (tr) editor.view.dispatch(tr.setMeta("addToHistory", false));
  }, [editor, literalText, modelKeys]);

  const focusAtExpanded = useCallback(
    (nextExpandedCursor: number) => {
      if (!editor) return;
      caretIsOutdatedRef.current = false;
      // view.focus() writes the state selection to the DOM as it focuses. A
      // bare DOM focus leaves the native caret at the start until
      // ProseMirror resyncs it 20ms later, and dictation tools type fast
      // enough to land keys there, ahead of the text already inserted.
      editor.view.focus();
      // A newer prompt is waiting to be applied (a chip was just inserted
      // through the store). Reporting the editor's stale text now would
      // overwrite that prompt; the pending rewrite places the caret instead.
      if (snapshotRef.current.value !== latestValueRef.current) return;
      const map = serializeEditorDoc(editor.state.doc);
      const flat = markdownToFlat(map, nextExpandedCursor);
      editor.commands.setTextSelection(flatToPm(map, flat));
      scrollTiptapCaretIntoView(editor);
      if (nextExpandedCursor === snapshotRef.current.expandedCursor) return;
      snapshotRef.current = {
        value: snapshotRef.current.value,
        cursor: collapseEditorCursor(snapshotRef.current.value, nextExpandedCursor),
        expandedCursor: nextExpandedCursor,
        contextIds: snapshotRef.current.contextIds,
      };
      selectionRangeRef.current = {
        start: snapshotRef.current.expandedCursor,
        end: snapshotRef.current.expandedCursor,
      };
      onChangeRef.current(
        snapshotRef.current.value,
        snapshotRef.current.cursor,
        snapshotRef.current.expandedCursor,
        literalText,
        snapshotRef.current.contextIds,
      );
    },
    [collapseEditorCursor, editor, literalText],
  );

  useImperativeHandle(
    editorRef,
    () => ({
      focus: () => {
        if (caretIsOutdatedRef.current) {
          focusAtExpanded(snapshotRef.current.value.length);
          return;
        }
        editor.view.focus();
        scrollTiptapCaretIntoView(editor);
      },
      focusAt: (nextCursor) => {
        const { value } = snapshotRef.current;
        focusAtExpanded(expandEditorCursor(value, clampEditorCursor(value, nextCursor)));
      },
      focusAtEnd: () => {
        focusAtExpanded(snapshotRef.current.value.length);
      },
      readSelectionRange: () => {
        const { value } = readSnapshot();
        const { start, end } = selectionRangeRef.current;
        const waiting = waitingDraftRef.current;
        if (!waiting) return { start, end };
        const composed = composedTextRef.current;
        return {
          start: carryDraftPosition(value, waiting.value, start, composed),
          end: carryDraftPosition(value, waiting.value, end, composed),
        };
      },
      captureAttachmentInsertion: () =>
        editor ? captureComposerAttachmentInsertion(editor) : undefined,
      removeAttachments: (batch) => {
        if (!editor.isEditable || editor.view.composing || waitingDraftRef.current) return null;
        const { tr } = editor.state;
        const contextIds = attachmentContextIds(batch);
        const chips = findChildren(
          tr.doc,
          (node) =>
            node.type.name === "composer-context-reference" && contextIds.has(node.attrs.contextId),
        );
        // Work backwards so repeated references keep their positions. Take one
        // adjoining space with each chip, as a thumbnail's remove button does.
        for (const { pos, node } of chips.toReversed()) {
          const after = tr.doc.resolve(pos + node.nodeSize);
          const end = after.pos + (after.nodeAfter?.text?.startsWith(" ") ? 1 : 0);
          const takeBefore =
            (end === after.pos || end === after.end()) &&
            tr.doc.resolve(pos).nodeBefore?.text?.endsWith(" ");
          tr.delete(takeBefore ? pos - 1 : pos, end);
        }
        tr.step(new AttachmentStep(batch, true));
        editor.view.dispatch(markAsClipboardEdit(tr, "cut"));
        const doc = editor.state.doc;
        const depth = undoDepth(editor.state);
        return () =>
          !editor.isDestroyed &&
          editor.state.doc === doc &&
          undoDepth(editor.state) === depth &&
          editor.commands.undo();
      },
      pasteWithFiles: ({ clipboardData, references, insertion, onUndone }) => {
        const { view } = editor;
        const place = insertion?.take() ?? null;
        const caret = view.state.selection;
        const start = place?.from ?? caret.from;
        const movedOn = place !== null && (place.from !== caret.from || place.to !== caret.to);
        const select = (from: number, to: number) => {
          const { doc, tr } = view.state;
          view.dispatch(tr.setSelection(TextSelection.between(doc.resolve(from), doc.resolve(to))));
        };
        if (movedOn) select(place.from, place.to);
        const mapping = new Mapping();
        const track = ({ transaction }: EditorEvents["transaction"]) =>
          mapping.appendMapping(transaction.mapping);
        editor.on("transaction", track);
        const pasted = pasteTextRef.current(
          view,
          clipboardData,
          references,
          (tr) => insertion?.mark(tr, start) ?? tr,
        );
        if (!pasted) captureComposerAttachmentInsertion(editor).insert(references);
        editor.off("transaction", track);
        let range = { from: start, to: view.state.selection.to };
        if (movedOn) {
          const { doc, tr } = view.state;
          view.dispatch(tr.setSelection(caret.getBookmark().map(mapping).resolve(doc)));
        }
        if (!onUndone) return;
        const watch = ({ transaction }: EditorEvents["transaction"]) => {
          range = {
            from: transaction.mapping.map(range.from, 1),
            to: transaction.mapping.map(range.to, -1),
          };
          if (range.to > range.from) return;
          editor.off("transaction", watch);
          if (isHistoryTransaction(transaction)) onUndone();
        };
        editor.on("transaction", watch);
      },
      requestCitationComment: (request) => {
        citationRequestRef.current = request;
        if (!editor) return;
        const map = serializeEditorDoc(editor.state.doc);
        if (map.value !== request.value) return;
        const target = map.runs.find(
          (run) =>
            run.kind === "token" &&
            run.nodeName === "composer-citation" &&
            run.mdStart === request.citationStart,
        );
        if (!target) return;
        const node = editor.state.doc.nodeAt(target.pmPos);
        const citeKey = (node?.attrs as { citeKey?: string } | undefined)?.citeKey;
        if (citeKey) {
          citationRequestRef.current = null;
          setOpenCitation({
            key: citeKey,
            sourceAnchor: request.sourceAnchor,
            removeOnCancel: request.insertedSpaces,
          });
        }
      },
      readSnapshot: () => {
        const snapshot = readSnapshot();
        const waiting = waitingDraftRef.current;
        if (!waiting) return snapshot;
        const expandedCursor = carryDraftPosition(
          snapshot.value,
          waiting.value,
          snapshot.expandedCursor,
          composedTextRef.current,
        );
        return {
          value: waiting.value,
          cursor: collapseEditorCursor(waiting.value, expandedCursor),
          expandedCursor,
          contextIds: literalText ? [] : collectInlineContextIds(waiting.value),
        };
      },
      isCaretOnVisualEdge: (edge) => {
        if (isInCodeBlock(editor.view)) {
          // The fence lines and language picker aren't editable. Measure the code itself,
          // including soft wraps, before Tiptap can add a paragraph on Up or Down.
          const { doc, selection } = editor.state;
          const { $from } = selection;
          const start = edge === "start";
          if (
            !selection.empty ||
            (start ? $from.before() !== 0 : $from.after() !== doc.content.size)
          ) {
            return false;
          }
          const text = $from.parent.textContent;
          const part = start ? text.slice(0, $from.parentOffset) : text.slice($from.parentOffset);
          return (
            !part || (!part.includes("\n") && editor.view.endOfTextblock(start ? "up" : "down"))
          );
        }
        const snapshot = readSnapshot();
        if (snapshot.value.length === 0) return true;
        const beforeCaret = snapshot.value.slice(0, snapshot.expandedCursor);
        const afterCaret = snapshot.value.slice(snapshot.expandedCursor);
        if (edge === "start" ? beforeCaret.includes("\n") : afterCaret.includes("\n")) {
          return false;
        }
        const rootElement = editor?.view.dom;
        const selection = window.getSelection();
        if (
          !rootElement ||
          !selection ||
          !selection.isCollapsed ||
          selection.rangeCount === 0 ||
          !selection.anchorNode ||
          !rootElement.contains(selection.anchorNode)
        ) {
          return false;
        }
        const caretRect = caretLineRect(selection.getRangeAt(0), edge);
        if (!caretRect) return false;
        const edgeElement =
          edge === "start" ? rootElement.firstElementChild : rootElement.lastElementChild;
        const edgeRect = (edgeElement ?? rootElement).getBoundingClientRect();
        const threshold = caretRect.height / 2;
        return edge === "start"
          ? caretRect.top - edgeRect.top < threshold
          : edgeRect.bottom - caretRect.bottom < threshold;
      },
      pendingInputWarning: () => {
        if (editor.view.composing) return "Finish typing or dictating, then try again.";
        // A click on Send closes the accent picker. The letter it was for goes as it stands.
        pendingAccentRef.current = false;
        if (!waitingDraftRef.current) return null;
        // Never send words the box has not shown yet: show them now, and let the person look.
        setCompositionSettledTick((tick) => tick + 1);
        return "This message just changed. Check it, then send it.";
      },
      keepWordsAsTyped: () => {
        if (editor) keepComposerWordsAsTyped(editor.view);
      },
    }),
    [
      clampEditorCursor,
      collapseEditorCursor,
      editor,
      expandEditorCursor,
      focusAtExpanded,
      literalText,
      readSnapshot,
    ],
  );

  const handleCopyCut = useCallback(
    (event: React.ClipboardEvent, cut: boolean) => {
      const build = buildFragmentRef.current;
      if (!editor || (cut && !editor.isEditable)) return;
      const clipboardData = event.clipboardData;
      const { from, to } = editor.state.selection;
      if (from === to || selectionInOneCodeBlock(editor.state)) return;
      const text = serializeSelection(editor.state.doc, from, to);
      const contextIds = literalText ? [] : Array.from(new Set(collectInlineContextIds(text)));
      const fragment = contextIds.length > 0 ? build?.(contextIds) : null;
      event.preventDefault();
      clipboardData.setData("text/plain", text);
      if (fragment) {
        clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
        clipboardData.setData("text/html", encodeComposerContextClipboardHtml(text, fragment));
      }
      if (cut) {
        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            markAsClipboardEdit(tr, "cut");
            return true;
          })
          .deleteSelection()
          .run();
      }
    },
    [editor, literalText],
  );

  // React draws a code block beside the editor's own element, so what happens to the clipboard
  // inside one passes only the element around both. So does what happens in a comment's field.
  const isInEditor = (event: React.ClipboardEvent) =>
    event.target instanceof Element && mountedEditorDom(editor).contains(event.target);

  return (
    <RichComposerSkillsContext value={skills}>
      <ComposerContextRecordsContext value={contextRecords}>
        <ComposerCitationCommentContext value={citationCommentActions}>
          <div
            className={cn(
              "relative flow-root font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)",
              containerClassName,
            )}
            onPasteCapture={(event) => {
              if (!isInEditor(event)) return;
              // Text goes into a code block as it is, however long.
              if (isInCodeBlock(editor.view) && event.clipboardData.files.length === 0) return;
              onPaste(event);
            }}
            onCopyCapture={(event) => {
              if (isInEditor(event)) handleCopyCut(event, false);
            }}
            onCutCapture={(event) => {
              if (isInEditor(event)) handleCopyCut(event, true);
            }}
          >
            <KeptEditorContent
              editor={editor}
              onKeyDown={(event) => {
                if (
                  event.key === "Control" ||
                  event.key === "Meta" ||
                  event.key === "Alt" ||
                  event.key === "Shift"
                ) {
                  onPageScrollRelease?.();
                }
                if (event.key !== "PageUp" && event.key !== "PageDown") return;
                const target = event.currentTarget.querySelector(
                  '[data-testid="composer-editor"]',
                ) as HTMLElement | null;
                if (!target) return;
                const pageScrollKey = getTimelinePageScrollKey({
                  altKey: event.altKey,
                  clientHeight: target.clientHeight,
                  ctrlKey: event.ctrlKey,
                  defaultPrevented: event.defaultPrevented,
                  isComposing: event.nativeEvent.isComposing,
                  key: event.key,
                  keyCode: event.keyCode,
                  metaKey: event.metaKey,
                  scrollHeight: target.scrollHeight,
                  scrollTop: target.scrollTop,
                  shiftKey: event.shiftKey,
                });
                if (!pageScrollKey) {
                  onPageScrollRelease?.();
                  return;
                }
                if (!onPageScrollKeyDown) return;
                event.preventDefault();
                onPageScrollKeyDown(pageScrollKey);
              }}
              onKeyUp={(event) => onPageScrollKeyUp?.(event.key)}
              onBlur={onPageScrollRelease}
            />
            {!literalText ? (
              <ComposerEmojiMenu
                editor={editor}
                disabled={disabled}
                onKeyHandlerChange={setEmojiKeyHandler}
              />
            ) : null}
            {isEmpty && contextRecords.size === 0 && placeholder ? (
              <div
                data-composer-placeholder=""
                className={cn(
                  "pointer-events-none absolute inset-0 leading-relaxed text-placeholder",
                  !literalText && "pe-8",
                  placeholderClassName,
                )}
              >
                {placeholder}
              </div>
            ) : null}
          </div>
        </ComposerCitationCommentContext>
      </ComposerContextRecordsContext>
    </RichComposerSkillsContext>
  );
}

/**
 * Insert pasted markdown at the selection, rebuilding inline tokens as chips
 * and styled spans as marks.
 *
 * Newlines always become paragraph splits — never trailing hard breaks, which
 * render no visible line — so pasted text lands exactly as typed.
 */
function insertMarkdownParagraphs(
  value: string,
  skillLabelFor: (name: string) => SkillMeta,
  options: {
    styling: boolean;
    blocks?: boolean;
    literalText?: boolean;
    literalLength?: number;
    modelExists?: (instanceId: string, model: string) => boolean;
  },
  insertContent: (content: JSONContent[] | JSONContent) => void,
): void {
  if (options.blocks === false && !options.literalLength && /^(?:```|~~~)/.test(value)) {
    const parsed: JSONContent[] = buildTiptapContent(value.replace(/\n$/, ""), skillLabelFor, {
      ...options,
      blocks: true,
    });
    if (parsed.length === 1 && parsed[0]?.type === "codeBlock" && parsed[0].attrs?.close) {
      insertContent(parsed);
      return;
    }
  }
  const blocks = buildTiptapContent(value, skillLabelFor, options);
  if (blocks.length === 1 && blocks[0]?.type === "paragraph") {
    const inline = (blocks[0]?.content ?? []) as JSONContent[];
    if (inline.length === 0) return;
    insertContent(inline);
    return;
  }
  insertContent(blocks as JSONContent[]);
}

/**
 * Follow a programmatically placed caret: native scrolling only happens for
 * real input, so controlled rewrites, pastes, and focus restores scroll the
 * composer to the caret explicitly.
 */
function scrollTiptapCaretIntoView(editor: TiptapEditor): void {
  editor.view.dispatch(editor.state.tr.scrollIntoView());
}

/**
 * Client rect of the caret's visual line, so prompt history keeps claiming
 * ArrowUp/Down only at the first and last soft-wrapped lines.
 */
function caretLineRect(range: Range, edge: "start" | "end"): DOMRect | null {
  const collapsedRects = Array.from(range.getClientRects()).filter((rect) => rect.height > 0);
  const collapsedRect = edge === "start" ? collapsedRects.at(-1) : collapsedRects[0];
  if (collapsedRect) return collapsedRect;

  const container = range.startContainer;
  // TEXT_NODE without importing the DOM lib's Node (shadowed by Tiptap's).
  if (container.nodeType === 3) {
    const textNode = container as Text;
    if (textNode.data.length === 0) return null;
    const probeStart = Math.max(
      0,
      Math.min(
        edge === "start" ? range.startOffset : range.startOffset - 1,
        textNode.data.length - 1,
      ),
    );
    const probeRange = document.createRange();
    probeRange.setStart(textNode, probeStart);
    probeRange.setEnd(textNode, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
    const boundingRect = probeRange.getBoundingClientRect();
    return boundingRect.height > 0 ? boundingRect : null;
  }

  if (!(container instanceof HTMLElement)) return null;
  const neighbour =
    container.childNodes[Math.max(0, range.startOffset - 1)] ??
    container.childNodes[range.startOffset];
  if (neighbour instanceof HTMLElement) {
    const neighbourRect = neighbour.getBoundingClientRect();
    if (neighbourRect.height > 0) return neighbourRect;
  } else if (neighbour instanceof Text && neighbour.data.length > 0) {
    const isBeforeCaret = neighbour === container.childNodes[range.startOffset - 1];
    const probeStart = isBeforeCaret ? neighbour.data.length - 1 : 0;
    const probeRange = document.createRange();
    probeRange.setStart(neighbour, probeStart);
    probeRange.setEnd(neighbour, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
  }
  const containerRect = container.getBoundingClientRect();
  return containerRect.height > 0 ? containerRect : null;
}
