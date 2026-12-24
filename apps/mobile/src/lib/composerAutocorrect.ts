/**
 * Fix typos as you type, for the phone's native composer. The rules are the
 * Mac composer's (apps/web/src/components/composerAutocorrect.ts), applied to
 * the draft's plain text instead of a ProseMirror document:
 *
 * - A word is looked at when a typed space or punctuation finishes it. Only
 *   its letters may change, never case, punctuation or spacing.
 * - Words of three letters or fewer wait for the next word.
 * - Checks run one at a time, each reading the text as it is when it starts.
 * - A kept word gets one more look when the next word finishes, and a fix
 *   gives the next kept word one more look.
 * - A fix the user takes back (Delete right after it, the bubble on the word,
 *   or Undo) teaches the corrector to leave that word alone.
 *
 * The editor applies fixes and reverts itself, so it can register them with
 * UIKit's undo; this session only decides, and follows the text it reports.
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

/** Structurally the shared AutocorrectEngine; a fake in tests. */
export interface ComposerAutocorrector {
  readonly correct: (
    request: ComposerAutocorrectRequest,
    signal?: AbortSignal,
  ) => Promise<ComposerAutocorrectFix | null>;
  readonly needsCheck?: (request: ComposerAutocorrectRequest) => boolean;
  readonly learnWord: (word: string) => void;
}

export interface ComposerAutocorrectSelection {
  readonly start: number;
  readonly end: number;
}

/** A fixed word, in offsets of the current text: underlined, and reverted by a tap. */
export interface ComposerAutocorrectMark {
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
}

export interface ComposerAutocorrectEdit extends ComposerAutocorrectMark {
  /** Delete right after the finishing character may take this fix back. */
  readonly backspaceUndoes: boolean;
}

export interface ComposerAutocorrectSessionOptions {
  /** The ready corrector, or null while it loads (that word goes unchecked). */
  readonly getCorrector: () => ComposerAutocorrector | null;
  readonly isEnabled: () => boolean;
  /**
   * Replaces `original` with `replacement` in the editor, which checks the
   * text and caret again. Resolves whether it did.
   */
  readonly applyFix: (edit: ComposerAutocorrectEdit) => Promise<boolean>;
  /** The user took a fix back: remember the word on this device, and never change it again. */
  readonly onWordLearned: (word: string) => void;
  readonly onMarksChange: (marks: readonly ComposerAutocorrectMark[]) => void;
  /** Ranges the editor draws as one chip; the model sees each as one stand-in character. */
  readonly atomRanges?: (
    text: string,
  ) => ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

export interface ComposerAutocorrectSession {
  /** Every text and caret state the editor reports, in order. */
  readonly observe: (text: string, selection: ComposerAutocorrectSelection) => void;
  readonly dispose: () => void;
}

interface Range {
  readonly from: number;
  readonly to: number;
}

interface TrackedFix extends Range {
  readonly id: number;
  readonly original: string;
  readonly replacement: string;
}

interface PendingCheck extends Range {
  readonly id: number;
  readonly word: string;
  readonly abort: AbortController;
}

/** A finished word the corrector kept, checked again once the next word gives it context. */
interface UnfixedWord extends Range {
  readonly id: number;
  readonly word: string;
}

/** One edit between two reported texts: `prev[start, prevEnd)` became `next[start, nextEnd)`. */
interface TextChange {
  readonly start: number;
  readonly prevEnd: number;
  readonly nextEnd: number;
}

/** Characters that finish a word. Apostrophes and hyphens stay inside words. */
const WORD_BOUNDARY = /^[\s.,!?;:)\]}"]$/;
const WORD_BEFORE_CARET = /[A-Za-z][A-Za-z']*$/;
const CODE_FENCE = /^\s*(```|~~~)/;
const CONTEXT_BEFORE = 320;
const CONTEXT_AFTER = 80;
/** Words this short wait for the next word before their only look. */
const SHORT_WORD_LENGTH = 3;
/** A chip is one character to the model, as on the Mac. */
const LEAF_TEXT = "￼";
/** Longest wait for the editor's text to show a fix it applied. */
const LANDING_TIMEOUT_MS = 500;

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

/**
 * The edit from `prev` to `next`. A run of equal characters makes the spot
 * ambiguous ("a  b" from "a b"), so the caret decides when it can: typing
 * leaves it right after what was inserted, deleting at the deletion.
 */
export function diffComposerText(
  prev: string,
  next: string,
  caret: number | null,
): TextChange | null {
  if (prev === next) return null;
  const delta = next.length - prev.length;
  if (caret !== null) {
    if (delta > 0) {
      const start = caret - delta;
      if (
        start >= 0 &&
        caret <= next.length &&
        next.startsWith(prev.slice(0, start)) &&
        next.endsWith(prev.slice(start))
      ) {
        return { start, prevEnd: start, nextEnd: caret };
      }
    } else if (delta < 0) {
      const start = caret;
      if (
        start <= next.length &&
        prev.startsWith(next.slice(0, start)) &&
        prev.endsWith(next.slice(start))
      ) {
        return { start, prevEnd: start - delta, nextEnd: start };
      }
    }
  }
  let start = 0;
  const shorter = Math.min(prev.length, next.length);
  while (start < shorter && prev.charCodeAt(start) === next.charCodeAt(start)) start++;
  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd--;
    nextEnd--;
  }
  return { start, prevEnd, nextEnd };
}

/** ProseMirror's position mapping over one replaced range. */
function mapPosition(
  pos: number,
  change: TextChange,
  assoc: 1 | -1,
): { pos: number; across: boolean } {
  const { start, prevEnd, nextEnd } = change;
  if (pos < start) return { pos, across: false };
  if (pos > prevEnd) return { pos: pos + nextEnd - prevEnd, across: false };
  const side = prevEnd === start ? assoc : pos === start ? -1 : pos === prevEnd ? 1 : assoc;
  return {
    pos: side < 0 ? start : nextEnd,
    across: pos !== start && pos !== prevEnd,
  };
}

function mapRange(change: TextChange, range: Range): Range | null {
  const from = mapPosition(range.from, change, 1);
  const to = mapPosition(range.to, change, -1);
  if (from.across || to.across || to.pos <= from.pos) return null;
  return { from: from.pos, to: to.pos };
}

/** Whether `change` turned exactly `range`'s `before` into `after` and nothing else. */
function swapsWord(
  change: TextChange,
  prev: string,
  next: string,
  range: Range,
  before: string,
  after: string,
): boolean {
  return (
    change.start >= range.from &&
    change.prevEnd <= range.to &&
    next.length - prev.length === after.length - before.length &&
    prev.slice(range.from, range.to) === before &&
    next.slice(range.from, range.from + after.length) === after
  );
}

function lineBounds(text: string, from: number, to: number): Range {
  const lineStart = text.lastIndexOf("\n", from - 1) + 1;
  const lineEnd = text.indexOf("\n", to);
  return { from: from === 0 ? 0 : lineStart, to: lineEnd < 0 ? text.length : lineEnd };
}

/** Whether the line starting at `lineStart` sits inside a fenced code block. */
function insideCodeFence(text: string, lineStart: number): boolean {
  if (lineStart === 0) return false;
  let inside = false;
  for (const line of text.slice(0, lineStart - 1).split("\n")) {
    if (CODE_FENCE.test(line)) inside = !inside;
  }
  return inside;
}

function atomsIn(
  atoms: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  line: Range,
): Range[] {
  return atoms
    .filter((atom) => atom.end > atom.start && atom.start >= line.from && atom.end <= line.to)
    .map((atom) => ({ from: atom.start, to: atom.end }))
    .sort((a, b) => a.from - b.from);
}

function overlapsAtom(atoms: readonly Range[], range: Range): boolean {
  return atoms.some((atom) => atom.from < range.to && atom.to > range.from);
}

/** The finished word that ends at `end` on its line, if any. */
export function findComposerWordBefore(
  text: string,
  end: number,
  atoms: ReadonlyArray<{ readonly start: number; readonly end: number }> = [],
): { from: number; to: number; word: string } | null {
  const line = lineBounds(text, end, end);
  if (insideCodeFence(text, line.from)) return null;
  const match = WORD_BEFORE_CARET.exec(text.slice(line.from, end));
  if (!match) return null;
  const word = match[0].replace(/'+$/, "");
  if (word.length < 2) return null;
  const from = end - match[0].length;
  const range = { from, to: from + word.length };
  if (overlapsAtom(atomsIn(atoms, line), { from, to: end })) return null;
  return { ...range, word };
}

/** What the corrector sees for one word: its line with chips collapsed, trimmed around it. */
export function composerAutocorrectRequest(
  text: string,
  range: Range,
  atoms: ReadonlyArray<{ readonly start: number; readonly end: number }> = [],
): ComposerAutocorrectRequest | null {
  if (range.from < 0 || range.to > text.length || range.to <= range.from) return null;
  const line = lineBounds(text, range.from, range.to);
  const lineAtoms = atomsIn(atoms, line);
  if (overlapsAtom(lineAtoms, range)) return null;
  let collapsed = "";
  let cursor = line.from;
  let shift = 0;
  for (const atom of lineAtoms) {
    if (atom.from < cursor) continue;
    collapsed += text.slice(cursor, atom.from) + LEAF_TEXT;
    if (atom.to <= range.from) shift += atom.to - atom.from - 1;
    cursor = atom.to;
  }
  collapsed += text.slice(cursor, line.to);
  const wordStart = range.from - line.from - shift;
  const wordEnd = wordStart + (range.to - range.from);
  const sliceStart = Math.max(0, wordStart - CONTEXT_BEFORE);
  const sliceEnd = Math.min(collapsed.length, wordEnd + CONTEXT_AFTER);
  return {
    text: collapsed.slice(sliceStart, sliceEnd),
    wordStart: wordStart - sliceStart,
    wordEnd: wordEnd - sliceStart,
  };
}

export function createComposerAutocorrectSession(
  options: ComposerAutocorrectSessionOptions,
  initial: { readonly text: string; readonly selection: ComposerAutocorrectSelection },
): ComposerAutocorrectSession {
  let text = initial.text;
  let selection = initial.selection;
  let fixes: readonly TrackedFix[] = [];
  let pending: readonly PendingCheck[] = [];
  let unfixed: readonly UnfixedWord[] = [];
  /** The fix sent to the editor whose text has not come back yet. */
  let applying: TrackedFix | null = null;
  /** Resolves once the editor's text shows the fix sent (or that it never will). */
  let landing: { readonly id: number; readonly resolve: () => void } | null = null;
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;
  let nextId = 1;

  const landed = (id: number) => {
    if (landing?.id !== id) return;
    landing.resolve();
    landing = null;
  };

  /** The editor answers before or after its text event; later checks read the fixed text. */
  const waitForLanding = (id: number) =>
    new Promise<void>((resolve) => {
      landing = { id, resolve };
      setTimeout(() => landed(id), LANDING_TIMEOUT_MS);
    });

  const atoms = () => options.atomRanges?.(text) ?? [];

  const learned = (word: string) => options.onWordLearned(word);

  const publishMarks = () => {
    options.onMarksChange(
      fixes.map((fix) => ({
        start: fix.from,
        end: fix.to,
        original: fix.original,
        replacement: fix.replacement,
      })),
    );
  };

  const settle = (id: number, kept: UnfixedWord | null, recheckedId: number | null) => {
    pending = pending.filter((check) => check.id !== id);
    if (recheckedId !== null || kept) {
      unfixed = [
        ...unfixed.filter((word) => word.id !== recheckedId),
        ...(kept ? [kept] : []),
      ].slice(-2);
    }
  };

  /**
   * Queues one look at a finished word. `recheckOf` is set for the second and
   * last look at a word kept earlier, once the words around it changed.
   */
  const check = (word: { from: number; to: number; word: string }, recheckOf: number | null) => {
    if (disposed || !options.getCorrector()) return;
    const job: PendingCheck = { id: nextId++, ...word, abort: new AbortController() };
    pending = [...pending, job];
    queue = queue.then(() => runCheck(job.id, recheckOf)).catch(() => {});
  };

  const runCheck = async (id: number, recheckOf: number | null): Promise<void> => {
    if (disposed) return;
    const isFollowUp = recheckOf !== null;
    const job = pending.find((candidate) => candidate.id === id);
    // Edited or deleted while it waited.
    if (!job) return;
    const corrector = options.getCorrector();
    const request = composerAutocorrectRequest(text, job, atoms());
    if (!corrector || !request) {
      settle(id, null, recheckOf);
      return;
    }
    const previousId = isFollowUp
      ? null
      : (unfixed.findLast((candidate) => candidate.to <= job.from)?.id ?? null);
    if (corrector.needsCheck && !corrector.needsCheck(request)) {
      settle(id, null, recheckOf);
      if (previousId !== null) {
        const previous = unfixed.find((candidate) => candidate.id === previousId);
        if (previous) check(previous, previous.id);
      }
      return;
    }
    const result = await corrector.correct(request, job.abort.signal).catch(() => null);
    if (disposed) return;
    const current = pending.find((candidate) => candidate.id === id);
    if (!current) return;
    const usable =
      result !== null &&
      result.start === request.wordStart &&
      result.end === request.wordEnd &&
      result.original === current.word &&
      isLettersOnlyFix(current.word, result.replacement) &&
      options.isEnabled();
    const head = selection.end;
    const caretInWord = head >= current.from && head <= current.to;
    let fixedFrom: number | null = null;
    if (!usable || !result || selection.start !== selection.end || caretInWord) {
      const keepForRecheck =
        !usable && !isFollowUp && (!corrector.needsCheck || corrector.needsCheck(request));
      settle(
        id,
        keepForRecheck ? { id, from: current.from, to: current.to, word: current.word } : null,
        recheckOf,
      );
    } else {
      const fix: TrackedFix = {
        id,
        from: current.from,
        to: current.to,
        original: current.word,
        replacement: result.replacement,
      };
      applying = fix;
      const applied = await options
        .applyFix({
          start: fix.from,
          end: fix.to,
          original: fix.original,
          replacement: fix.replacement,
          backspaceUndoes: !isFollowUp,
        })
        .catch(() => false);
      if (disposed) return;
      if (applied && applying?.id === id) await waitForLanding(id);
      if (disposed) return;
      if (applying?.id === id) applying = null;
      fixedFrom = applied ? (fixes.find((candidate) => candidate.id === id)?.from ?? null) : null;
      settle(id, null, recheckOf);
    }
    // A fix changes the left side of the next kept word ("switched ot nacl"
    // -> "switched it nacl"), so that word gets its second look.
    if (fixedFrom !== null) {
      const after = fixedFrom;
      const later = unfixed.find((candidate) => candidate.from > after);
      if (later) check(later, later.id);
    }
    // The kept word before this one now has its right side ("ot nacl").
    if (previousId !== null) {
      const previous = unfixed.find((candidate) => candidate.id === previousId);
      if (previous) check(previous, previous.id);
    }
  };

  const observe = (nextText: string, nextSelection: ComposerAutocorrectSelection) => {
    if (disposed) return;
    const prevText = text;
    text = nextText;
    selection = nextSelection;
    const caret = nextSelection.start === nextSelection.end ? nextSelection.end : null;
    const change = diffComposerText(prevText, nextText, caret);
    if (!change) return;

    const fixesBefore = fixes;
    const keptFixes: TrackedFix[] = [];
    for (const fix of fixes) {
      const mapped = mapRange(change, fix);
      if (mapped && nextText.slice(mapped.from, mapped.to) === fix.replacement) {
        keptFixes.push({ ...fix, ...mapped });
      } else if (swapsWord(change, prevText, nextText, fix, fix.replacement, fix.original)) {
        // Delete, the bubble, or Undo put the typed word back.
        learned(fix.original);
      }
    }
    if (applying) {
      const sent = applying;
      if (swapsWord(change, prevText, nextText, sent, sent.original, sent.replacement)) {
        keptFixes.push({ ...sent, to: sent.from + sent.replacement.length });
        applying = null;
      } else {
        const mapped = mapRange(change, sent);
        applying =
          mapped && nextText.slice(mapped.from, mapped.to) === sent.original
            ? { ...sent, ...mapped }
            : null;
      }
      if (!applying) landed(sent.id);
    }
    fixes = keptFixes;

    const keptPending: PendingCheck[] = [];
    for (const job of pending) {
      const mapped = mapRange(change, job);
      if (mapped && nextText.slice(mapped.from, mapped.to) === job.word) {
        keptPending.push({ ...job, ...mapped });
      } else {
        job.abort.abort();
      }
    }
    pending = keptPending;
    unfixed = unfixed.flatMap((word) => {
      const mapped = mapRange(change, word);
      return mapped && nextText.slice(mapped.from, mapped.to) === word.word
        ? [{ ...word, ...mapped }]
        : [];
    });

    if (
      fixes.length !== fixesBefore.length ||
      fixes.some(
        (fix, index) => fix.from !== fixesBefore[index]?.from || fix.id !== fixesBefore[index]?.id,
      )
    ) {
      publishMarks();
    }

    // Only typing finishes a word: one boundary character inserted at the caret.
    const typed =
      change.prevEnd === change.start &&
      change.nextEnd === change.start + 1 &&
      caret === change.nextEnd &&
      WORD_BOUNDARY.test(nextText.charAt(change.start));
    if (!typed || !options.isEnabled()) return;
    const word = findComposerWordBefore(nextText, change.start, atoms());
    if (!word) return;
    // "ot" could be "it", "to" or "of": a short word waits for the word after
    // it and is looked at once, with both sides known.
    if (word.word.length <= SHORT_WORD_LENGTH) {
      unfixed = [...unfixed, { id: nextId++, ...word }].slice(-2);
      return;
    }
    check(word, null);
  };

  return {
    observe,
    dispose: () => {
      disposed = true;
      for (const job of pending) job.abort.abort();
      pending = [];
      landing?.resolve();
    },
  };
}
