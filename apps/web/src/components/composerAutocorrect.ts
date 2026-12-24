import { Extension } from "@tiptap/core";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

/**
 * Fix typos as you type. When a word is finished with a space or punctuation,
 * the word before it goes to an on-device corrector; a confident fix replaces
 * the letters only (never case, punctuation or spacing), gets a faint
 * underline, and can be undone with Backspace right away, a click on the word,
 * or Cmd+Z. An undone fix teaches the corrector to leave that word alone.
 */

export interface ComposerAutocorrectRequest {
  readonly text: string;
  readonly wordStart: number;
  readonly wordEnd: number;
}

export interface ComposerAutocorrectFix {
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
  readonly confidence: number;
}

/** Structurally the RemoteCorrector; a fake in tests. */
export interface ComposerAutocorrector {
  /** "skipped" when no words around it could ever get this one changed: it needs no second look. */
  readonly correct: (
    request: ComposerAutocorrectRequest,
    signal?: AbortSignal,
  ) => Promise<ComposerAutocorrectFix | "skipped" | null>;
  readonly learnWord: (word: string) => void;
}

export interface ComposerAutocorrectOptions {
  /** The ready corrector, or null while it loads (that word goes unchecked). */
  readonly getCorrector: () => ComposerAutocorrector | null;
  /** Called when the user undoes a fix, to remember the word on this device. */
  readonly onWordLearned?: (word: string) => void;
}

interface TrackedFix {
  readonly id: number;
  readonly from: number;
  readonly to: number;
  readonly original: string;
  readonly replacement: string;
}

interface PendingCheck {
  readonly id: number;
  readonly from: number;
  readonly to: number;
  readonly word: string;
  readonly abort: AbortController;
}

/** A finished word the corrector kept, checked again once the next word gives it context. */
interface UnfixedWord {
  readonly id: number;
  readonly from: number;
  readonly to: number;
  readonly word: string;
}

interface AutocorrectState {
  readonly fixes: readonly TrackedFix[];
  readonly pending: readonly PendingCheck[];
  /** The fix Backspace undoes, until any other edit. */
  readonly undoable: number | null;
  /** The fix whose undo bubble is showing. */
  readonly open: number | null;
  /** The last two words kept as typed, newest last. */
  readonly unfixed: readonly UnfixedWord[];
}

type AutocorrectMeta =
  | { readonly type: "pending"; readonly check: PendingCheck }
  | {
      readonly type: "settled";
      readonly id: number;
      readonly unfixed: UnfixedWord | null;
      readonly recheckedId: number | null;
    }
  | { readonly type: "fixed"; readonly fix: TrackedFix; readonly undoable: boolean }
  | { readonly type: "reverted"; readonly id: number }
  | { readonly type: "open"; readonly id: number | null };

export interface ComposerAutocorrectStorage {
  /** Set by the composer from the setting; read at every finished word. */
  enabled: boolean;
}

declare module "@tiptap/core" {
  interface Storage {
    composerAutocorrect: ComposerAutocorrectStorage;
  }
}

/** Turns checking on or off for one editor, without rebuilding it. */
export function setComposerAutocorrectEnabled(
  editor: { readonly storage: { composerAutocorrect: ComposerAutocorrectStorage } },
  enabled: boolean,
): void {
  editor.storage.composerAutocorrect.enabled = enabled;
}

export const composerAutocorrectKey = new PluginKey<AutocorrectState>("composer-autocorrect");

const EMPTY_STATE: AutocorrectState = {
  fixes: [],
  pending: [],
  undoable: null,
  open: null,
  unfixed: [],
};

/** Characters that finish a word. Apostrophes and hyphens stay inside words. */
const WORD_BOUNDARY = /^[\s.,!?;:)\]}"]$/;
const WORD_BEFORE_CARET = /[A-Za-z][A-Za-z']*$/;
const CONTEXT_BEFORE = 320;
const CONTEXT_AFTER = 80;
/** Words this short wait for the next word before their only look. */
const SHORT_WORD_LENGTH = 3;
/** A stalled worker must not hold up the composer's one-at-a-time checks. */
const CORRECT_TIMEOUT_MS = 20_000;
/** Chips and other inline atoms take one position each; one stand-in character keeps offsets equal. */
const LEAF_TEXT = "￼";

let nextId = 1;

function letterSkeleton(word: string): string {
  return word.replace(/[A-Za-z]/g, "a");
}

function casePattern(word: string): "lower" | "capital" | "other" {
  if (word === word.toLowerCase()) return "lower";
  const rest = word.slice(1);
  if (word[0] === word[0]?.toUpperCase() && rest === rest.toLowerCase()) return "capital";
  return "other";
}

/**
 * Defense in depth over whatever the corrector returns: only letters may
 * change, and the case pattern must stay what the user typed.
 */
export function isLettersOnlyFix(original: string, replacement: string): boolean {
  if (replacement === original || replacement.length === 0) return false;
  if (!/^[A-Za-z']+$/.test(replacement)) return false;
  const originalCase = casePattern(original);
  if (originalCase === "other" || casePattern(replacement) !== originalCase) return false;
  // Apostrophes may not appear, vanish or move. Letters may still be added
  // or dropped before them ("goverment's") or after them ("they'r"), so an
  // apostrophe stays put when it keeps its place from the start or the end.
  if (!/^[A-Za-z']+$/.test(original)) return false;
  const apostrophes = (word: string, fromEnd: boolean) =>
    [...word]
      .flatMap((char, index) => (char === "'" ? [fromEnd ? word.length - index : index] : []))
      .join(",");
  const samePlace = (fromEnd: boolean) =>
    apostrophes(original, fromEnd) === apostrophes(replacement, fromEnd);
  if (!samePlace(false) && !samePlace(true)) return false;
  return letterSkeleton(original).length > 0;
}

function hasCodeMark(doc: ProseMirrorNode, from: number, to: number): boolean {
  let code = false;
  doc.nodesBetween(from, to, (node) => {
    if (
      node.isText &&
      node.marks.some((mark) => mark.type.spec.code || mark.type.name === "code")
    ) {
      code = true;
    }
    return !code;
  });
  return code;
}

/** The finished word that ends at `end` inside its text block, if any. */
export function findWordBefore(
  state: EditorState,
  end: number,
): { from: number; to: number; word: string } | null {
  const $end = state.doc.resolve(end);
  const block = $end.parent;
  if (!block.isTextblock || block.type.spec.code) return null;
  const before = block.textBetween(0, $end.parentOffset, undefined, LEAF_TEXT);
  const match = WORD_BEFORE_CARET.exec(before);
  if (!match) return null;
  const word = match[0].replace(/'+$/, "");
  if (word.length < 2) return null;
  const from = end - match[0].length;
  const to = from + word.length;
  if (hasCodeMark(state.doc, from, to)) return null;
  return { from, to, word };
}

function requestFor(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): ComposerAutocorrectRequest | null {
  const $from = doc.resolve(from);
  const block = $from.parent;
  if (!block.isTextblock) return null;
  const blockStart = $from.start();
  const text = block.textBetween(0, block.content.size, undefined, LEAF_TEXT);
  const wordStart = from - blockStart;
  const wordEnd = to - blockStart;
  const sliceStart = Math.max(0, wordStart - CONTEXT_BEFORE);
  const sliceEnd = Math.min(text.length, wordEnd + CONTEXT_AFTER);
  return {
    text: text.slice(sliceStart, sliceEnd),
    wordStart: wordStart - sliceStart,
    wordEnd: wordEnd - sliceStart,
  };
}

function mapRange(tr: Transaction, from: number, to: number): { from: number; to: number } | null {
  const start = tr.mapping.mapResult(from, 1);
  const end = tr.mapping.mapResult(to, -1);
  if (start.deletedAcross || end.deletedAcross || end.pos <= start.pos) return null;
  return { from: start.pos, to: end.pos };
}

function textAt(doc: ProseMirrorNode, from: number, to: number): string | null {
  if (from < 0 || to > doc.content.size || to <= from) return null;
  return doc.textBetween(from, to, undefined, LEAF_TEXT);
}

function applyState(
  tr: Transaction,
  value: AutocorrectState,
  newState: EditorState,
  learned: (word: string) => void,
): AutocorrectState {
  const meta = tr.getMeta(composerAutocorrectKey) as AutocorrectMeta | undefined;
  let { fixes, pending, undoable, open, unfixed } = value;

  if (tr.docChanged) {
    const doc = newState.doc;
    const undoing = isHistoryTransaction(tr);
    const keptFixes: TrackedFix[] = [];
    for (const fix of fixes) {
      const mapped = mapRange(tr, fix.from, fix.to);
      if (mapped && textAt(doc, mapped.from, mapped.to) === fix.replacement) {
        keptFixes.push({ ...fix, ...mapped });
        continue;
      }
      // Cmd+Z put the typed word back: treat it like any other undo of a fix.
      if (undoing) {
        const start = tr.mapping.map(fix.from, -1);
        if (textAt(doc, start, start + fix.original.length) === fix.original) learned(fix.original);
      }
    }
    fixes = keptFixes;
    const keptPending: PendingCheck[] = [];
    for (const check of pending) {
      const mapped = mapRange(tr, check.from, check.to);
      if (mapped && textAt(doc, mapped.from, mapped.to) === check.word) {
        keptPending.push({ ...check, ...mapped });
      } else {
        check.abort.abort();
      }
    }
    pending = keptPending;
    if (unfixed.length > 0) {
      const keptUnfixed: UnfixedWord[] = [];
      for (const word of unfixed) {
        const mapped = mapRange(tr, word.from, word.to);
        if (mapped && textAt(doc, mapped.from, mapped.to) === word.word) {
          keptUnfixed.push({ ...word, ...mapped });
        }
      }
      unfixed = keptUnfixed;
    }
    if (meta?.type !== "fixed") undoable = null;
    if (meta?.type !== "open") open = null;
  }

  switch (meta?.type) {
    case "pending":
      pending = [...pending, meta.check];
      break;
    case "settled":
      pending = pending.filter((check) => check.id !== meta.id);
      if (meta.recheckedId !== null || meta.unfixed) {
        unfixed = [
          ...unfixed.filter((word) => word.id !== meta.recheckedId),
          ...(meta.unfixed ? [meta.unfixed] : []),
        ].slice(-2);
      }
      break;
    case "fixed":
      fixes = [...fixes, meta.fix];
      undoable = meta.undoable ? meta.fix.id : undoable;
      break;
    case "reverted":
      fixes = fixes.filter((fix) => fix.id !== meta.id);
      if (undoable === meta.id) undoable = null;
      open = null;
      break;
    case "open":
      open = meta.id;
      break;
  }

  // The undo bubble belongs to the word the caret is on.
  if (open !== null && meta?.type !== "open" && !tr.docChanged && tr.selectionSet) {
    const fix = fixes.find((candidate) => candidate.id === open);
    const head = newState.selection.head;
    if (!fix || head < fix.from || head > fix.to) open = null;
  }

  if (
    fixes === value.fixes &&
    pending === value.pending &&
    undoable === value.undoable &&
    open === value.open &&
    unfixed === value.unfixed
  ) {
    return value;
  }
  return { fixes, pending, undoable, open, unfixed };
}

function revertFix(view: EditorView, fix: TrackedFix, learned: (word: string) => void): void {
  const tr = closeHistory(view.state.tr.insertText(fix.original, fix.from, fix.to));
  tr.setMeta(composerAutocorrectKey, { type: "reverted", id: fix.id } satisfies AutocorrectMeta);
  view.dispatch(tr);
  learned(fix.original);
}

interface CheckContext {
  readonly options: ComposerAutocorrectOptions;
  readonly isEnabled: () => boolean;
  /** Checks run one at a time, each reading the text as it is when it starts. */
  queue: Promise<void>;
}

function settle(
  view: EditorView,
  id: number,
  unfixed: UnfixedWord | null,
  recheckedId: number | null,
): void {
  view.dispatch(
    view.state.tr
      .setMeta(composerAutocorrectKey, {
        type: "settled",
        id,
        unfixed,
        recheckedId,
      } satisfies AutocorrectMeta)
      .setMeta("addToHistory", false),
  );
}

/**
 * Queues one look at a finished word. `recheckOf` is set for the second and
 * last look at a word kept earlier, once the words around it changed.
 */
function check(
  view: EditorView,
  word: { from: number; to: number; word: string },
  context: CheckContext,
  recheckOf: number | null,
): void {
  if (view.isDestroyed || !context.options.getCorrector()) return;
  const pending: PendingCheck = { id: nextId++, ...word, abort: new AbortController() };
  view.dispatch(
    view.state.tr
      .setMeta(composerAutocorrectKey, {
        type: "pending",
        check: pending,
      } satisfies AutocorrectMeta)
      .setMeta("addToHistory", false),
  );
  context.queue = context.queue
    .then(() => runCheck(view, pending.id, context, recheckOf))
    .catch(() => {});
}

async function runCheck(
  view: EditorView,
  id: number,
  context: CheckContext,
  recheckOf: number | null,
): Promise<void> {
  if (view.isDestroyed) return;
  const isFollowUp = recheckOf !== null;
  const job = composerAutocorrectKey.getState(view.state)?.pending.find((p) => p.id === id);
  // Edited or deleted while it waited.
  if (!job) return;
  const corrector = context.options.getCorrector();
  const request = requestFor(view.state.doc, job.from, job.to);
  if (!corrector || !request) {
    settle(view, id, null, recheckOf);
    return;
  }
  const previousId = isFollowUp
    ? null
    : (composerAutocorrectKey
        .getState(view.state)
        ?.unfixed.findLast((candidate) => candidate.to <= job.from)?.id ?? null);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const answer = await Promise.race([
    corrector.correct(request, job.abort.signal).catch(() => null),
    new Promise<null>((resolve) => {
      timeout = setTimeout(() => {
        job.abort.abort();
        resolve(null);
      }, CORRECT_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (timeout !== undefined) clearTimeout(timeout);
  });
  const result = answer === "skipped" ? null : answer;
  if (view.isDestroyed) return;
  const current = composerAutocorrectKey
    .getState(view.state)
    ?.pending.find((candidate) => candidate.id === id);
  if (!current) return;
  const usable =
    result !== null &&
    result.start === request.wordStart &&
    result.end === request.wordEnd &&
    result.original === current.word &&
    isLettersOnlyFix(current.word, result.replacement) &&
    context.isEnabled();
  const { head, empty } = view.state.selection;
  const caretInWord = head >= current.from && head <= current.to;
  let fixedTo: number | null = null;
  if (!usable || !result || !empty || caretInWord) {
    const keepForRecheck = !usable && !isFollowUp && answer !== "skipped";
    settle(
      view,
      id,
      keepForRecheck ? { id, from: current.from, to: current.to, word: current.word } : null,
      recheckOf,
    );
  } else {
    const fix: TrackedFix = {
      id,
      from: current.from,
      to: current.from + result.replacement.length,
      original: current.word,
      replacement: result.replacement,
    };
    // Its own undo step, so Cmd+Z takes back the fix and not the typing.
    const tr = closeHistory(view.state.tr.insertText(result.replacement, current.from, current.to));
    // Backspace undoes the newest fix only while the caret still sits right
    // after the space or punctuation that finished the word.
    const boundary = textAt(tr.doc, fix.to, fix.to + 1);
    const caretAfterBoundary = tr.selection.empty && tr.selection.head === fix.to + 1;
    tr.setMeta(composerAutocorrectKey, {
      type: "fixed",
      fix,
      undoable:
        !isFollowUp && caretAfterBoundary && boundary !== null && WORD_BOUNDARY.test(boundary),
    } satisfies AutocorrectMeta);
    view.dispatch(tr);
    fixedTo = fix.to;
    settle(view, id, null, recheckOf);
  }
  const settled = composerAutocorrectKey.getState(view.state);
  // A fix changes the left side of the next kept word ("switched ot nacl"
  // -> "switched it nacl"), so that word gets its second look.
  if (fixedTo !== null) {
    const after = fixedTo;
    const later = settled?.unfixed.find((candidate) => candidate.from > after);
    if (later) check(view, later, context, later.id);
  }
  // The kept word before this one now has its right side ("ot nacl").
  if (previousId !== null) {
    const previous = settled?.unfixed.find((candidate) => candidate.id === previousId);
    if (previous) check(view, previous, context, previous.id);
  }
}

function fixDecorations(state: AutocorrectState, doc: ProseMirrorNode): DecorationSet {
  if (state.fixes.length === 0) return DecorationSet.empty;
  return DecorationSet.create(
    doc,
    state.fixes.map((fix) =>
      Decoration.inline(fix.from, fix.to, {
        class: "composer-autocorrected",
        "data-autocorrect-original": fix.original,
      }),
    ),
  );
}

const UNDO_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>';

/** The small "change back" bubble over a fixed word the user clicked. */
class UndoBubble {
  private readonly element: HTMLButtonElement;
  private shownFor: number | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly learned: (word: string) => void,
  ) {
    const element = document.createElement("button");
    element.type = "button";
    element.className =
      "composer-autocorrect-undo fixed z-50 hidden items-center gap-1.5 rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md hover:bg-accent";
    // Keep the caret in the composer while the bubble is pressed.
    element.addEventListener("mousedown", (event) => event.preventDefault());
    element.addEventListener("click", () => {
      const state = composerAutocorrectKey.getState(this.view.state);
      const fix = state?.fixes.find((candidate) => candidate.id === state.open);
      if (fix) revertFix(this.view, fix, this.learned);
      this.view.focus();
    });
    document.body.append(element);
    this.element = element;
  }

  update(): void {
    const state = composerAutocorrectKey.getState(this.view.state);
    const fix = state?.fixes.find((candidate) => candidate.id === state.open);
    if (!fix || !this.view.hasFocus()) {
      this.hide();
      return;
    }
    if (this.shownFor !== fix.id) {
      this.element.innerHTML = UNDO_ICON;
      const label = document.createElement("span");
      label.textContent = fix.original;
      this.element.append(label);
      this.element.title = `Change back to “${fix.original}”`;
      this.element.setAttribute("aria-label", `Change back to ${fix.original}`);
      this.shownFor = fix.id;
    }
    const start = this.view.coordsAtPos(fix.from);
    this.element.style.left = `${Math.round(start.left)}px`;
    this.element.classList.remove("hidden");
    this.element.classList.add("flex");
    const height = this.element.offsetHeight || 24;
    this.element.style.top = `${Math.round(start.top - height - 6)}px`;
  }

  hide(): void {
    this.shownFor = null;
    this.element.classList.add("hidden");
    this.element.classList.remove("flex");
  }

  destroy(): void {
    this.element.remove();
  }
}

export const ComposerAutocorrectExtension = Extension.create<
  ComposerAutocorrectOptions,
  ComposerAutocorrectStorage
>({
  name: "composerAutocorrect",
  addOptions() {
    return {
      getCorrector: () => null,
    };
  },
  addStorage() {
    return { enabled: false };
  },
  addProseMirrorPlugins() {
    const options = this.options;
    const storage = this.storage;
    const context: CheckContext = {
      options,
      isEnabled: () => storage.enabled,
      queue: Promise.resolve(),
    };
    const learned = (word: string) => {
      options.getCorrector()?.learnWord(word);
      options.onWordLearned?.(word);
    };
    return [
      new Plugin<AutocorrectState>({
        key: composerAutocorrectKey,
        state: {
          init: () => EMPTY_STATE,
          apply: (tr, value, _old, newState) => applyState(tr, value, newState, learned),
        },
        props: {
          decorations(state) {
            const value = composerAutocorrectKey.getState(state);
            return value ? fixDecorations(value, state.doc) : null;
          },
          handleTextInput(view, from, to, text) {
            if (from !== to || !WORD_BOUNDARY.test(text) || view.composing) return false;
            if (!storage.enabled) return false;
            const word = findWordBefore(view.state, from);
            if (!word) return false;
            // Runs once the typed character is in the document.
            queueMicrotask(() => {
              if (view.isDestroyed) return;
              if (textAt(view.state.doc, word.from, word.to) !== word.word) return;
              // "ot" could be "it", "to" or "of": a short word waits for the
              // word after it and is looked at once, with both sides known.
              if (word.word.length <= SHORT_WORD_LENGTH) {
                view.dispatch(
                  view.state.tr
                    .setMeta(composerAutocorrectKey, {
                      type: "settled",
                      id: -1,
                      unfixed: { id: nextId++, ...word },
                      recheckedId: null,
                    } satisfies AutocorrectMeta)
                    .setMeta("addToHistory", false),
                );
                return;
              }
              check(view, word, context, null);
            });
            return false;
          },
          handleKeyDown(view, event) {
            if (
              event.key !== "Backspace" ||
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              event.shiftKey ||
              event.isComposing
            ) {
              return false;
            }
            const state = composerAutocorrectKey.getState(view.state);
            const fix = state?.fixes.find((candidate) => candidate.id === state.undoable);
            const selection = view.state.selection;
            if (!fix || !selection.empty || selection.head !== fix.to + 1) return false;
            revertFix(view, fix, learned);
            return true;
          },
          handleClick(view, pos) {
            const state = composerAutocorrectKey.getState(view.state);
            const fix = state?.fixes.find(
              (candidate) => pos >= candidate.from && pos <= candidate.to,
            );
            if (!fix && state?.open == null) return false;
            view.dispatch(
              view.state.tr
                .setMeta(composerAutocorrectKey, {
                  type: "open",
                  id: fix?.id ?? null,
                } satisfies AutocorrectMeta)
                .setMeta("addToHistory", false),
            );
            return false;
          },
          handleDOMEvents: {
            blur(view) {
              const state = composerAutocorrectKey.getState(view.state);
              if (state?.open != null) {
                view.dispatch(
                  view.state.tr
                    .setMeta(composerAutocorrectKey, {
                      type: "open",
                      id: null,
                    } satisfies AutocorrectMeta)
                    .setMeta("addToHistory", false),
                );
              }
              return false;
            },
          },
        },
        view(view) {
          const bubble = new UndoBubble(view, learned);
          const onScroll = () => bubble.hide();
          view.dom.addEventListener("scroll", onScroll, { passive: true });
          return {
            update: () => bubble.update(),
            destroy: () => {
              view.dom.removeEventListener("scroll", onScroll);
              for (const check of composerAutocorrectKey.getState(view.state)?.pending ?? []) {
                check.abort.abort();
              }
              bubble.destroy();
            },
          };
        },
      }),
    ];
  },
});
