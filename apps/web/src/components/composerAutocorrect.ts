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
 * or Cmd+Z. An undone fix teaches the corrector to leave that word alone; with Cmd+Z only
 * once the user goes on with the word, as undoing on past the fix removes the typo itself.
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
  /** Somebody types: get ready for the word. */
  readonly typing?: () => void;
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

/**
 * A word standing as typed: one the corrector kept, checked again once the next word gives it
 * context, or one whose fix was undone.
 */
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
  /** Words Cmd+Z put back as typed, learned when the user goes on with them. */
  readonly takenBack: readonly UnfixedWord[];
}

type AutocorrectMeta =
  /** `recheckOf` is the kept word this look is for: it has no other coming. */
  | { readonly type: "pending"; readonly check: PendingCheck; readonly recheckOf: number | null }
  | { readonly type: "settled"; readonly id: number; readonly unfixed: UnfixedWord | null }
  | { readonly type: "fixed"; readonly fix: TrackedFix; readonly undoable: boolean }
  | { readonly type: "reverted"; readonly id: number }
  | { readonly type: "open"; readonly id: number | null }
  | { readonly type: "kept" };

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

/** Ends every look still under way: the words so far stay as they stand. */
export function keepComposerWordsAsTyped(view: EditorView): void {
  const state = composerAutocorrectKey.getState(view.state);
  if (!state || (state.pending.length === 0 && state.unfixed.length === 0)) return;
  view.dispatch(
    view.state.tr
      .setMeta(composerAutocorrectKey, { type: "kept" } satisfies AutocorrectMeta)
      .setMeta("addToHistory", false),
  );
}

const EMPTY_STATE: AutocorrectState = {
  fixes: [],
  pending: [],
  undoable: null,
  open: null,
  unfixed: [],
  takenBack: [],
};

/** Characters that finish a word. Apostrophes and hyphens stay inside words. */
const WORD_BOUNDARY = /^[\s.,!?;:)\]}"]$/;
/** What follows a word that turned out to be part of a name: `config.json`, `redis:7`. */
const NAME_GOES_ON = /^(?:[.:]?[A-Za-z0-9_/]|[\\@=-])/;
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

/** A line that opens or closes a code fence. "```one line```" is neither. */
const CODE_FENCE = /^\s*(?:```[^`]*$|~~~)/;

/** Whether the block at `pos` is a line of code between typed fences, as in plain mode. */
function isInTypedFence(doc: ProseMirrorNode, pos: number): boolean {
  let inside = false;
  const last = doc.resolve(pos).index(0);
  for (let index = 0; index < last; index++) {
    const block = doc.child(index);
    if (block.type.name === "paragraph" && CODE_FENCE.test(block.textContent)) inside = !inside;
  }
  return inside;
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
  // Read back from the caret. A forward search ending in $ retries at every letter
  // of a long pasted token when a period or space follows it.
  let stop = before.length;
  while (before[stop - 1] === "'") stop--;
  let start = stop;
  while (start > 0 && /[A-Za-z']/.test(before[start - 1]!)) start--;
  // Non-ASCII letters or combining marks directly before the ASCII tail mean this is an accented
  // or non-Latin word ("über", "möglich", "français", "e\u0301tude"), not an English word fragment.
  if (start > 0 && /[\p{L}\p{M}]/u.test(before[start - 1]!)) return null;
  while (start < stop && before[start] === "'") start++;
  if (stop - start < 2) return null;
  const word = before.slice(start, stop);
  const from = $end.start() + start;
  const to = $end.start() + stop;
  if (hasCodeMark(state.doc, from, to) || isInTypedFence(state.doc, from)) return null;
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

/**
 * A dot or colon finishes a word at once, but `minio.` can still become
 * `minio.local`: an address or file name, whose words are never typos.
 */
function isPartOfName(doc: ProseMirrorNode, to: number): boolean {
  const $to = doc.resolve(to);
  const after = $to.parent.textBetween(
    $to.parentOffset,
    Math.min($to.parent.content.size, $to.parentOffset + 2),
    undefined,
    LEAF_TEXT,
  );
  return NAME_GOES_ON.test(after);
}

/** Those of `words` the change left standing, where they are now. */
function keptWords(
  tr: Transaction,
  doc: ProseMirrorNode,
  words: readonly UnfixedWord[],
): readonly UnfixedWord[] {
  return words.flatMap((word) => {
    const mapped = mapRange(tr, word.from, word.to);
    return mapped && textAt(doc, mapped.from, mapped.to) === word.word
      ? [{ ...word, ...mapped }]
      : [];
  });
}

function applyState(
  tr: Transaction,
  value: AutocorrectState,
  newState: EditorState,
  learned: (word: string) => void,
): AutocorrectState {
  const meta = tr.getMeta(composerAutocorrectKey) as AutocorrectMeta | undefined;
  let { fixes, pending, undoable, open, unfixed, takenBack } = value;

  if (tr.docChanged) {
    const doc = newState.doc;
    const undoing = isHistoryTransaction(tr);
    if (takenBack.length > 0) {
      // Typing on, or a message sent and gone: not undoing further, deleting, or a fix elsewhere.
      const grew = doc.content.size > tr.before.content.size;
      const sent = doc.textContent === "";
      const goesOn = !undoing && !meta && (grew || sent);
      // Going on by mending the word itself, or with another draft, says nothing for it.
      const standing = sent ? takenBack : keptWords(tr, doc, takenBack);
      if (goesOn) for (const word of standing) learned(word.word);
      takenBack = goesOn ? [] : standing;
    }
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
        const to = start + fix.original.length;
        if (textAt(doc, start, to) === fix.original)
          takenBack = [...takenBack, { id: fix.id, from: start, to, word: fix.original }];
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
    if (unfixed.length > 0) unfixed = keptWords(tr, doc, unfixed);
    if (meta?.type !== "fixed") undoable = null;
    if (meta?.type !== "open") open = null;
  }

  switch (meta?.type) {
    case "pending":
      pending = [...pending, meta.check];
      if (meta.recheckOf !== null) unfixed = unfixed.filter((word) => word.id !== meta.recheckOf);
      break;
    case "settled":
      pending = pending.filter((check) => check.id !== meta.id);
      if (meta.unfixed) {
        unfixed = [...unfixed, meta.unfixed].sort((a, b) => a.from - b.from).slice(-2);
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
    case "kept":
      for (const check of pending) check.abort.abort();
      pending = [];
      unfixed = [];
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
    unfixed === value.unfixed &&
    takenBack === value.takenBack
  ) {
    return value;
  }
  return { fixes, pending, undoable, open, unfixed, takenBack };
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
  resumeAfterComposition?: () => void;
}

function settle(view: EditorView, id: number, unfixed: UnfixedWord | null): void {
  view.dispatch(
    view.state.tr
      .setMeta(composerAutocorrectKey, {
        type: "settled",
        id,
        unfixed,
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
        recheckOf,
      } satisfies AutocorrectMeta)
      .setMeta("addToHistory", false),
  );
  context.queue = context.queue
    .then(() => runCheck(view, pending.id, context, recheckOf))
    .catch(() => {});
}

/** The editor takes in the composed text up to 20 ms after the browser says it is finished. */
const COMPOSITION_SETTLES_MS = 50;

/**
 * Resolves once no accent, Japanese word or live dictation is being composed. Changing its line
 * makes the browser start the composition over beside what it had already put in the text.
 */
async function compositionEnded(view: EditorView, context: CheckContext): Promise<void> {
  while (view.composing && !view.isDestroyed) {
    await new Promise<void>((resolve) => {
      const settled = () => {
        view.dom.removeEventListener("compositionend", settled);
        delete context.resumeAfterComposition;
        setTimeout(resolve, COMPOSITION_SETTLES_MS);
      };
      context.resumeAfterComposition = settled;
      view.dom.addEventListener("compositionend", settled);
    });
  }
}

/** Queues the second look of the kept words before `pos`: the word there is their right side. */
function lookAgainBefore(view: EditorView, pos: number, context: CheckContext): void {
  const kept = composerAutocorrectKey.getState(view.state)?.unfixed ?? [];
  for (const word of kept) if (word.to <= pos) check(view, word, context, word.id);
}

/** Looks at a word the user has just finished, once what finished it is in the document. */
function wordFinished(
  view: EditorView,
  word: { from: number; to: number; word: string },
  context: CheckContext,
): void {
  queueMicrotask(() => {
    if (view.isDestroyed) return;
    if (textAt(view.state.doc, word.from, word.to) !== word.word) return;
    // "ot" could be "it", "to" or "of": a short word waits for the
    // word after it and is looked at once, with both sides known.
    if (word.word.length <= SHORT_WORD_LENGTH) {
      lookAgainBefore(view, word.from, context);
      view.dispatch(
        view.state.tr
          .setMeta(composerAutocorrectKey, {
            type: "settled",
            id: -1,
            unfixed: { id: nextId++, ...word },
          } satisfies AutocorrectMeta)
          .setMeta("addToHistory", false),
      );
      return;
    }
    check(view, word, context, null);
  });
}

/** Where the caret was when a new line took it: a line is two positions, in a list four. */
function lineBrokenAt(before: EditorState, after: EditorState): number | null {
  const grown = after.doc.content.size - before.doc.content.size;
  if ((grown !== 2 && grown !== 4) || !before.selection.empty || !after.selection.empty)
    return null;
  const { head, $head } = after.selection;
  return $head.parentOffset === 0 && head - grown === before.selection.head
    ? before.selection.head
    : null;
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
    settle(view, id, null);
    return;
  }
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
  if (result) await compositionEnded(view, context);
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
    !isPartOfName(view.state.doc, current.to) &&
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
    settle(view, id, null);
  }
  const settled = composerAutocorrectKey.getState(view.state);
  // A fix changes the left side of the next kept word ("switched ot nacl"
  // -> "switched it nacl"), so that word gets its second look.
  if (fixedTo !== null) {
    const after = fixedTo;
    const later = settled?.unfixed.find((candidate) => candidate.from > after);
    if (later) check(view, later, context, later.id);
  }
  // The kept words before this one now have their right side ("ot nacl").
  if (!isFollowUp) lookAgainBefore(view, current.from, context);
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
        // The fix came right after the dot, and the next key made it a name: the typed word returns.
        appendTransaction(transactions, oldState, newState) {
          const undoable = composerAutocorrectKey.getState(oldState)?.undoable ?? null;
          if (undoable === null || !transactions.some((tr) => tr.docChanged)) return null;
          const fix = composerAutocorrectKey
            .getState(newState)
            ?.fixes.find((candidate) => candidate.id === undoable);
          if (!fix || !isPartOfName(newState.doc, fix.to)) return null;
          return newState.tr
            .insertText(fix.original, fix.from, fix.to)
            .setMeta(composerAutocorrectKey, {
              type: "reverted",
              id: fix.id,
            } satisfies AutocorrectMeta);
        },
        props: {
          decorations(state) {
            const value = composerAutocorrectKey.getState(state);
            return value ? fixDecorations(value, state.doc) : null;
          },
          handleTextInput(view, from, to, text) {
            if (storage.enabled) options.getCorrector()?.typing?.();
            if (from !== to || !WORD_BOUNDARY.test(text) || view.composing) return false;
            if (!storage.enabled) return false;
            const word = findWordBefore(view.state, from);
            if (!word) return false;
            wordFinished(view, word, context);
            return false;
          },
          handleKeyDown(view, event) {
            if (
              event.key !== "Backspace" ||
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              event.shiftKey ||
              event.isComposing ||
              event.keyCode === 229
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
            update: (view, before) => {
              // ProseMirror can end composition on a click or formatting change without compositionend.
              if (!view.composing) context.resumeAfterComposition?.();
              bubble.update();
              if (!storage.enabled || view.composing || before.doc === view.state.doc) return;
              const at = lineBrokenAt(before, view.state);
              const word = at === null ? null : findWordBefore(view.state, at);
              if (word) wordFinished(view, word, context);
            },
            destroy: () => {
              context.resumeAfterComposition?.();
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
