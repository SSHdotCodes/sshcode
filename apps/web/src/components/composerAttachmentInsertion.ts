import type { Editor, EditorEvents } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Selection, type Transaction } from "@tiptap/pm/state";
import { Step, StepResult } from "@tiptap/pm/transform";
import {
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
} from "../composer-rich-text-doc";
import {
  type ComposerInlineReference,
  type ComposerAttachmentIds,
  formatInlineContextReference,
  inlineContextReferenceReplacement,
} from "../lib/composerContextReferences";
import { markAsClipboardEdit } from "../composer-undo-grouping";

const INSERTION_ORDER_META = "composerAttachmentInsertionOrder";
let nextInsertionOrder = 0;

/** File chips and thumbnails move together, even in a draft with no text.
 * Keep only their ids in editor history. The composer owns the uploads. */
export class AttachmentStep extends Step {
  constructor(
    readonly batch: ComposerAttachmentIds,
    readonly remove = false,
  ) {
    super();
  }
  apply(doc: Node) {
    return StepResult.ok(doc);
  }
  invert() {
    return new AttachmentStep(this.batch, !this.remove);
  }
  map() {
    return this;
  }
  toJSON() {
    return { stepType: "attachments", ...this.batch, remove: this.remove };
  }
}

export function captureComposerAttachmentInsertion(editor: Editor) {
  const order = nextInsertionOrder++;
  let { from, to } = editor.state.selection;
  let lost = false;
  let edited = false;
  const track = ({ transaction, appendedTransactions }: EditorEvents["transaction"]) => {
    for (const tr of [transaction, ...appendedTransactions]) {
      edited ||= tr.docChanged;
      // Stay before text typed at the paste point, but after an earlier capture's references.
      const insertion: { order: number; from: number; end: number } | undefined =
        tr.getMeta(INSERTION_ORDER_META);
      const followsEarlier = insertion !== undefined && insertion.order < order;
      const start = tr.mapping.mapResult(from, followsEarlier ? 1 : -1);
      const end = tr.mapping.mapResult(to, followsEarlier ? 1 : -1);
      // Replacing the following space maps its start left regardless of association.
      if (followsEarlier && from === to && from === insertion.from) {
        from = to = insertion.end;
        continue;
      }
      // A replacement spanning the paste point (such as a controlled setContent) leaves no
      // position to keep, so the caller falls back to the current caret.
      lost ||= start.deletedAcross || end.deletedAcross;
      from = start.pos;
      to = start.deletedAfter || end.deletedBefore ? from : end.pos;
    }
  };
  editor.on("transaction", track);
  const dispose = () => {
    editor.off("transaction", track);
  };
  return {
    /** Whether nobody changed the text since: undo then means this insertion, not an earlier edit. */
    isUntouched: () => !edited && !editor.isDestroyed,
    recordShelfImages: (ids: readonly string[]) => {
      if (editor.isDestroyed || lost || !ids.length) return;
      editor.view.dispatch(
        markAsClipboardEdit(
          editor.state.tr.step(new AttachmentStep({ imageIds: ids, fileIds: [] })),
          "paste",
        ),
      );
    },
    /** Hands the place over to a paste of its own, or null when it is gone. */
    take: (): { from: number; to: number } | null => {
      dispose();
      return lost || editor.isDestroyed ? null : { from, to };
    },
    /** Tells insertions captured later at the same place to stay behind this paste. */
    mark: (tr: Transaction, start: number): Transaction =>
      tr.setMeta(INSERTION_ORDER_META, { order, from: start, end: tr.selection.to }),
    insert: (references: ReadonlyArray<ComposerInlineReference>): boolean => {
      dispose();
      if (lost || editor.isDestroyed || references.length === 0) return false;
      const nodeType = editor.schema.nodes["composer-context-reference"];
      if (!nodeType) return false;
      const map = serializeEditorDoc(editor.state.doc);
      const edit = inlineContextReferenceReplacement(
        map.value,
        {
          start: flatToMarkdown(map, pmToFlat(map, from)),
          end: flatToMarkdown(map, pmToFlat(map, to)),
        },
        references,
      );
      const { parent, parentOffset } = editor.state.doc.resolve(from);
      const acceptsReference = parent.type.contentMatch.matchType(nodeType) !== null;
      const content = acceptsReference
        ? references.flatMap((reference) => [
            editor.schema.node("path" in reference ? "composer-mention" : nodeType, {
              ...reference,
              source: formatInlineContextReference(reference),
            }),
            editor.schema.text(" "),
          ])
        : [editor.schema.text(edit.text)];
      if (acceptsReference && edit.text.startsWith(" ")) content.unshift(editor.schema.text(" "));
      const replaceEnd = flatToPm(map, markdownToFlat(map, edit.end));
      const tr = editor.state.tr;
      // Below a divider or a code block the caret is on its own line already.
      if (acceptsReference && parentOffset > 0 && edit.text.startsWith("\n")) tr.split(from);
      tr.replaceWith(tr.mapping.map(from), tr.mapping.map(replaceEnd), content);
      const end = tr.mapping.map(replaceEnd, 1);
      // Replaced words leave what came in their place selected, and the next key would delete it.
      const { selection } = editor.state;
      if (!selection.empty && selection.from === from && selection.to === to)
        tr.setSelection(Selection.near(tr.doc.resolve(end), -1));
      editor.view.dispatch(
        markAsClipboardEdit(tr, "paste").setMeta(INSERTION_ORDER_META, { order, from, end }),
      );
      return true;
    },
    dispose,
  };
}

export type ComposerAttachmentInsertion = ReturnType<typeof captureComposerAttachmentInsertion>;
