import type { ComposerContextId, ComposerContextKind } from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  removeComposerContextReferences,
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { RULE_LINE } from "~/composer-rich-text";

/**
 * Prompt-string operations on inline context references, independent of kind. Each context
 * kind's draft record supplies a `ComposerContextReference` (kind, id, label); the prompt owns
 * where the reference sits.
 */

export interface ComposerContextReference {
  kind: ComposerContextKind;
  contextId: string;
  label: string;
}

export interface ComposerAttachmentIds {
  imageIds: readonly string[];
  fileIds: readonly string[];
}

export function attachmentContextIds({ imageIds, fileIds }: ComposerAttachmentIds) {
  return new Set<string>([
    ...imageIds.map((id) => toKindScopedComposerContextId("image", id)),
    ...fileIds.map((id) => toKindScopedComposerContextId("file", id)),
  ]);
}

/** Local files too large to upload are mentions, with no attachment record. */
export type ComposerInlineReference = ComposerContextReference | { path: string };

/** Only for importing canonical records: undo one namespace before rebuilding a draft. */
export function producerIdFromComposerContextId(
  kind: ComposerContextKind,
  contextId: string,
): string {
  const prefix = `${kind}_`;
  return contextId.startsWith(prefix) ? contextId.slice(prefix.length) : contextId;
}

export function formatInlineContextReference(reference: ComposerInlineReference): string {
  if ("path" in reference) return serializeComposerFileLink(reference.path);
  return formatComposerContextReference({
    kind: reference.kind,
    contextId: reference.contextId as ComposerContextId,
    label: reference.label,
  });
}

/** Payload ids referenced by the prompt, once each in first-occurrence order. */
export function collectInlineContextIds(prompt: string): string[] {
  return Array.from(
    new Set(collectComposerContextReferences(prompt).map((occurrence) => occurrence.contextId)),
  );
}

/** Prose without any context link, for "does this prompt say anything" checks. */
export function stripInlineContextReferences(prompt: string): string {
  return replaceComposerContextReferences(prompt, () => "");
}

function isBoundaryWhitespace(char: string | undefined): boolean {
  return char === undefined || char === " " || char === "\n" || char === "\t" || char === "\r";
}

const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})[ \t]*\r?$/;

/** What goes before a chip at `start`. A divider or the end of a code block needs its own line. */
export function leadingBoundary(prompt: string, start: number): "" | " " | "\n" {
  if (isBoundaryWhitespace(prompt[start - 1])) return "";
  const line = prompt.slice(prompt.lastIndexOf("\n", start - 1) + 1, start);
  const endsLine = start === prompt.length || prompt[start] === "\n";
  return endsLine && (RULE_LINE.test(line) || FENCE_LINE.test(line)) ? "\n" : " ";
}

/** Replaces a selected range with chips, keeping word boundaries and the trailing caret space. */
export function inlineContextReferenceReplacement(
  prompt: string,
  selection: { start: number; end: number },
  references: ReadonlyArray<ComposerInlineReference>,
): { start: number; end: number; text: string } {
  const start = Math.max(0, Math.min(prompt.length, Math.floor(selection.start)));
  const end = Math.max(start, Math.min(prompt.length, Math.floor(selection.end)));
  return {
    start,
    end: prompt[end] === " " ? end + 1 : end,
    text: `${leadingBoundary(prompt, start)}${references.map(formatInlineContextReference).join(" ")} `,
  };
}

/** Inserts a link at the cursor, padding with spaces only where words would otherwise join. */
export function insertInlineContextReference(
  prompt: string,
  cursorInput: number,
  reference: ComposerInlineReference,
): { prompt: string; cursor: number } {
  const edit = inlineContextReferenceReplacement(prompt, { start: cursorInput, end: cursorInput }, [
    reference,
  ]);
  return {
    prompt: `${prompt.slice(0, edit.start)}${edit.text}${prompt.slice(edit.end)}`,
    cursor: edit.start + edit.text.length,
  };
}

/** Appends a link at the end of the prompt: the fallback when the caret is unknown. */
export function appendInlineContextReference(
  prompt: string,
  reference: ComposerInlineReference,
): string {
  return insertInlineContextReference(prompt, prompt.length, reference).prompt;
}

/** Removes every reference to `contextId` plus one neighbouring space each so words don't join. */
export function removeInlineContextReference(
  prompt: string,
  contextId: string | ReadonlySet<string>,
): { prompt: string; cursor: number } {
  const ids = typeof contextId === "string" ? new Set([contextId]) : contextId;
  const { text, cursor } = removeComposerContextReferences(prompt, ids);
  return { prompt: text, cursor };
}

/** Appends links for records the prompt does not reference yet, in the order given. */
export function ensureInlineContextReferences(
  prompt: string,
  references: ReadonlyArray<ComposerInlineReference>,
): string {
  const referenced = new Set(collectInlineContextIds(prompt));
  let result = prompt;
  for (const reference of references) {
    if ("contextId" in reference) {
      if (referenced.has(reference.contextId)) continue;
      referenced.add(reference.contextId);
    }
    result = appendInlineContextReference(result, reference);
  }
  return result;
}
