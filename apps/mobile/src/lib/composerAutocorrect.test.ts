import { describe, expect, it, vi } from "vite-plus/test";

import {
  composerAutocorrectRequest,
  createComposerAutocorrectSession,
  diffComposerText,
  isLettersOnlyFix,
  type ComposerAutocorrectEdit,
  type ComposerAutocorrectMark,
  type ComposerAutocorrectRequest,
  type ComposerAutocorrector,
  type ComposerAutocorrectSession,
} from "./composerAutocorrect";

/** Fixes known typos; a word fixes only once its right neighbour is known when listed in `needsNext`. */
function fakeCorrector(
  fixes: Record<string, string>,
  needsNext: Record<string, string> = {},
): ComposerAutocorrector & { calls: ComposerAutocorrectRequest[]; learned: string[] } {
  const calls: ComposerAutocorrectRequest[] = [];
  const learned: string[] = [];
  return {
    calls,
    learned,
    learnWord: (word) => learned.push(word),
    correct: async (request) => {
      calls.push(request);
      const original = request.text.slice(request.wordStart, request.wordEnd);
      if (learned.includes(original)) return null;
      let replacement = fixes[original];
      const next = needsNext[original];
      if (!replacement && next) {
        const after = request.text.slice(request.wordEnd).trim().split(/\s+/)[0] ?? "";
        if (after.length > 0) replacement = next;
      }
      if (!replacement) return null;
      return {
        start: request.wordStart,
        end: request.wordEnd,
        original,
        replacement,
        confidence: 0.9,
      };
    },
  };
}

/**
 * The native editor as the session sees it: it applies fixes and reverts
 * itself (checking the text and caret again) and reports every state.
 */
class FakeEditor {
  text = "";
  caret = 0;
  enabled = true;
  /** The native editor's answer arrives before its text event. */
  answerFirst = false;
  marks: readonly ComposerAutocorrectMark[] = [];
  wordsLearned: string[] = [];
  backspaceUndo: { from: number; to: number; original: string; replacement: string } | null = null;
  atoms: Array<{ start: number; end: number }> = [];
  readonly session: ComposerAutocorrectSession;

  constructor(readonly corrector: ComposerAutocorrector | null) {
    this.session = createComposerAutocorrectSession(
      {
        getCorrector: () => this.corrector,
        isEnabled: () => this.enabled,
        applyFix: (edit) => this.applyFix(edit),
        onWordLearned: (word) => {
          this.wordsLearned.push(word);
          this.corrector?.learnWord(word);
        },
        onMarksChange: (marks) => {
          this.marks = marks;
        },
        atomRanges: () => this.atoms,
      },
      { text: "", selection: { start: 0, end: 0 } },
    );
  }

  private report() {
    this.session.observe(this.text, { start: this.caret, end: this.caret });
  }

  private replace(from: number, to: number, text: string) {
    this.text = this.text.slice(0, from) + text + this.text.slice(to);
    if (this.caret >= to) this.caret += text.length - (to - from);
    else if (this.caret > from) this.caret = Math.min(this.caret, from + text.length);
  }

  type(text: string) {
    for (const character of text) {
      this.text = this.text.slice(0, this.caret) + character + this.text.slice(this.caret);
      this.caret += 1;
      this.backspaceUndo = null;
      this.report();
    }
  }

  moveCaret(position: number) {
    this.caret = position;
    this.report();
  }

  insertAt(position: number, text: string) {
    this.text = this.text.slice(0, position) + text + this.text.slice(position);
    if (this.caret >= position) this.caret += text.length;
    this.backspaceUndo = null;
    this.report();
  }

  backspace() {
    const undo = this.backspaceUndo;
    this.backspaceUndo = null;
    if (
      undo &&
      this.caret === undo.to + 1 &&
      this.text.slice(undo.from, undo.to) === undo.replacement
    ) {
      this.replace(undo.from, undo.to, undo.original);
      this.report();
      return "reverted";
    }
    this.text = this.text.slice(0, this.caret - 1) + this.text.slice(this.caret);
    this.caret -= 1;
    this.report();
    return "deleted";
  }

  /** Undo in UIKit takes back the fix as its own step. */
  undoFix(mark: ComposerAutocorrectMark) {
    this.replace(mark.start, mark.end, mark.original);
    this.backspaceUndo = null;
    this.report();
  }

  /** The bubble over a tapped fix. */
  tapChangeBack(mark: ComposerAutocorrectMark) {
    this.replace(mark.start, mark.end, mark.original);
    this.backspaceUndo = null;
    this.report();
  }

  private async applyFix(edit: ComposerAutocorrectEdit): Promise<boolean> {
    if (this.text.slice(edit.start, edit.end) !== edit.original) return false;
    if (this.caret >= edit.start && this.caret <= edit.end) return false;
    this.replace(edit.start, edit.end, edit.replacement);
    const fixedEnd = edit.start + edit.replacement.length;
    if (this.answerFirst) setTimeout(() => this.report(), 0);
    else this.report();
    this.backspaceUndo =
      edit.backspaceUndoes &&
      this.caret === fixedEnd + 1 &&
      /[\s.,!?;:)\]}"]/.test(this.text.charAt(fixedEnd))
        ? { from: edit.start, to: fixedEnd, original: edit.original, replacement: edit.replacement }
        : null;
    return true;
  }
}

const settle = async (rounds = 6) => {
  for (let round = 0; round < rounds; round++)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("isLettersOnlyFix", () => {
  it("allows letter changes that keep the case pattern", () => {
    expect(isLettersOnlyFix("swiycjed", "switched")).toBe(true);
    expect(isLettersOnlyFix("Teh", "The")).toBe(true);
  });

  it("refuses capitals, punctuation, apostrophes and spacing", () => {
    expect(isLettersOnlyFix("teh", "The")).toBe(false);
    expect(isLettersOnlyFix("dont", "don't")).toBe(false);
    expect(isLettersOnlyFix("ofthe", "of the")).toBe(false);
    expect(isLettersOnlyFix("NACL", "BACK")).toBe(false);
    expect(isLettersOnlyFix("don't", "do'nt")).toBe(false);
  });

  it("lets letters change on either side of an apostrophe that stays put", () => {
    expect(isLettersOnlyFix("goverment's", "government's")).toBe(true);
    expect(isLettersOnlyFix("they'r", "they're")).toBe(true);
    expect(isLettersOnlyFix("would'nt", "wouldn't")).toBe(false);
  });
});

describe("diffComposerText", () => {
  it("places typing at the caret when equal characters make it ambiguous", () => {
    // A space typed between "a" and an existing space, not after it.
    expect(diffComposerText("a b", "a  b", 2)).toEqual({ start: 1, prevEnd: 1, nextEnd: 2 });
    expect(diffComposerText("a b", "a  b", null)).toEqual({ start: 2, prevEnd: 2, nextEnd: 3 });
  });

  it("finds a replacement inside a word", () => {
    expect(diffComposerText("teh x", "the x", null)).toEqual({ start: 1, prevEnd: 3, nextEnd: 3 });
  });
});

describe("composerAutocorrectRequest", () => {
  it("sends the word's line with each chip as one character", () => {
    const text = "first line\nsee @src/app.ts thsi now";
    const from = text.indexOf("thsi");
    const atom = { start: text.indexOf("@"), end: text.indexOf(" thsi") };
    expect(composerAutocorrectRequest(text, { from, to: from + 4 }, [atom])).toEqual({
      text: "see ￼ thsi now",
      wordStart: 6,
      wordEnd: 10,
    });
  });
});

describe("phone composer autocorrect", () => {
  it("fixes the word a space finishes, marks it, and keeps the caret after the space", async () => {
    const editor = new FakeEditor(fakeCorrector({ swiycjed: "switched" }));
    editor.type("i swiycjed ");
    await settle();
    expect(editor.text).toBe("i switched ");
    expect(editor.caret).toBe(editor.text.length);
    expect(editor.marks).toEqual([
      { start: 2, end: 10, original: "swiycjed", replacement: "switched" },
    ]);
  });

  it("keeps tracking the fix when the editor answers before its text event", async () => {
    const editor = new FakeEditor(fakeCorrector({ swiycjed: "switched" }, { ot: "it" }));
    editor.answerFirst = true;
    editor.type("i swiycjed ot back ");
    await settle(10);
    expect(editor.text).toBe("i switched it back ");
    expect(editor.marks.map((mark) => mark.replacement)).toEqual(["switched", "it"]);
  });

  it("looks at the previous kept word again once the next word is known", async () => {
    const editor = new FakeEditor(
      fakeCorrector({ swiycjed: "switched", nacl: "back" }, { ot: "it" }),
    );
    editor.type("i swiycjed ot nacl ");
    await settle();
    expect(editor.text).toBe("i switched it back ");
  });

  it("checks the last word again once a second look fixed the word before it", async () => {
    // "nacl" only reads as "back" after "ot" became "it".
    const base = fakeCorrector({ swiycjed: "switched" }, { ot: "it" });
    const editor = new FakeEditor({
      learnWord: base.learnWord,
      correct: async (request) => {
        const original = request.text.slice(request.wordStart, request.wordEnd);
        if (original === "nacl" && request.text.includes(" it nacl")) {
          return {
            start: request.wordStart,
            end: request.wordEnd,
            original,
            replacement: "back",
            confidence: 0.9,
          };
        }
        return base.correct(request);
      },
    });
    editor.type("i swiycjed ot nacl ");
    await settle(10);
    expect(editor.text).toBe("i switched it back ");
  });

  it("decides a short word only once the next word is known", async () => {
    const corrector = fakeCorrector({}, { ot: "it" });
    const editor = new FakeEditor(corrector);
    editor.type("i ot ");
    await settle();
    expect(corrector.calls).toHaveLength(0);
    editor.type("back ");
    await settle();
    expect(editor.text).toBe("i it back ");
  });

  it("also looks at a word that only short words follow, once each", async () => {
    const corrector = fakeCorrector({}, { ot: "to", wierdd: "weird" });
    const editor = new FakeEditor(corrector);
    for (const word of "i want ot do it now wierdd as it is".split(" ")) {
      editor.type(`${word} `);
      await settle();
    }
    expect(editor.text).toBe("i want to do it now weird as it is ");
    const looks = corrector.calls.map(({ text, wordStart, wordEnd }) =>
      text.slice(wordStart, wordEnd),
    );
    expect(looks.filter((word) => word === "ot")).toHaveLength(1);
    expect(looks.filter((word) => word === "wierdd")).toHaveLength(2);
  });

  it("looks at every waiting word when typing is faster than the answers", async () => {
    const base = fakeCorrector({}, { ot: "to", wierdd: "weird", tge: "the" });
    const editor = new FakeEditor({
      learnWord: base.learnWord,
      correct: async (request) => {
        await settle();
        return base.correct(request);
      },
    });
    editor.type("i want ot do wierdd as it is in tge end of it now ");
    await vi.waitFor(() =>
      expect(editor.text).toBe("i want to do weird as it is in the end of it now "),
    );
  });

  it("never sends words inside a fenced code block or a chip", async () => {
    const corrector = fakeCorrector({ thsi: "this" });
    const editor = new FakeEditor(corrector);
    editor.type("```\nthsi ");
    await settle();
    expect(corrector.calls).toHaveLength(0);
    editor.type("\n```\n$thsi");
    editor.atoms = [{ start: editor.text.indexOf("$"), end: editor.text.length }];
    editor.type(" ");
    await settle();
    expect(corrector.calls).toHaveLength(0);
    expect(editor.text).toBe("```\nthsi \n```\n$thsi ");
  });

  it("goes on below a line of code in ``` marks", async () => {
    const editor = new FakeEditor(fakeCorrector({ thsi: "this" }));
    editor.type("```npm i```\nthsi ");
    await settle();
    expect(editor.text).toBe("```npm i```\nthis ");
  });

  it("ignores fixes that would change capitals or punctuation", async () => {
    const editor = new FakeEditor(fakeCorrector({ thsi: "This", dont: "don't" }));
    editor.type("thsi dont ");
    await settle();
    expect(editor.text).toBe("thsi dont ");
  });

  it("does nothing while the setting is off", async () => {
    const corrector = fakeCorrector({ thsi: "this" });
    const editor = new FakeEditor(corrector);
    editor.enabled = false;
    editor.type("thsi ");
    await settle();
    expect(editor.text).toBe("thsi ");
    expect(corrector.calls).toHaveLength(0);
  });

  it("leaves the word alone when the caret went back into it", async () => {
    let release: (() => void) | undefined;
    const base = fakeCorrector({ thsi: "this" });
    const editor = new FakeEditor({
      learnWord: base.learnWord,
      correct: (request) =>
        new Promise((resolve) => {
          release = () => void base.correct(request).then(resolve);
        }),
    });
    editor.type("thsi ");
    await settle();
    editor.moveCaret(3);
    release?.();
    await settle();
    expect(editor.text).toBe("thsi ");
  });

  it("drops a pending fix when the word is edited before it arrives", async () => {
    let release: (() => void) | undefined;
    const base = fakeCorrector({ thsi: "this" });
    const editor = new FakeEditor({
      learnWord: base.learnWord,
      correct: (request) =>
        new Promise((resolve) => {
          release = () => void base.correct(request).then(resolve);
        }),
    });
    editor.type("thsi ");
    await settle();
    editor.insertAt(2, "x");
    release?.();
    await settle();
    expect(editor.text).toBe("thxsi ");
  });

  it("Delete right after a fix changes it back and remembers the word", async () => {
    const corrector = fakeCorrector({ agyy: "any" });
    const editor = new FakeEditor(corrector);
    editor.type("use agyy ");
    await settle();
    expect(editor.text).toBe("use any ");
    expect(editor.backspace()).toBe("reverted");
    expect(editor.text).toBe("use agyy ");
    expect(editor.marks).toEqual([]);
    // Remembered once the user types on: the same word is left alone next time.
    editor.type("agyy ");
    expect(editor.wordsLearned).toEqual(["agyy"]);
    await settle();
    expect(editor.text).toBe("use agyy agyy ");
  });

  it("puts the typed word back when it turns out to be part of a name", async () => {
    for (const answerFirst of [false, true]) {
      const editor = new FakeEditor(fakeCorrector({ minio: "mini", postgrs: "postgres" }));
      editor.answerFirst = answerFirst;
      editor.type("open minio.");
      await settle();
      expect(editor.text).toBe("open mini.");
      editor.type("local");
      await settle();
      expect(editor.text).toBe("open minio.local");
      expect(editor.marks).toEqual([]);
      editor.type(" and postgrs:");
      await settle();
      editor.type("16");
      await settle();
      expect(editor.text).toBe("open minio.local and postgrs:16");
      expect(editor.caret).toBe(editor.text.length);
      // It was a name, not a fix the user turned down.
      expect(editor.wordsLearned).toEqual([]);
    }
  });

  it("does not fix a word that became a name while it was checked", async () => {
    const editor = new FakeEditor(fakeCorrector({ minio: "mini", thsi: "this" }));
    editor.type("open minio.lo");
    await settle();
    expect(editor.text).toBe("open minio.lo");
    editor.type(" thsi. Then");
    await settle();
    expect(editor.text).toBe("open minio.lo this. Then");
  });

  it("Delete after more typing deletes normally and learns nothing", async () => {
    const editor = new FakeEditor(fakeCorrector({ thsi: "this" }));
    editor.type("thsi ");
    await settle();
    editor.type("c");
    expect(editor.backspace()).toBe("deleted");
    expect(editor.text).toBe("this ");
    expect(editor.wordsLearned).toEqual([]);
  });

  it("Undo of just the fix remembers the word", async () => {
    const editor = new FakeEditor(fakeCorrector({ kubo: "kudos" }));
    editor.type("on kubo ");
    await settle();
    expect(editor.text).toBe("on kudos ");
    editor.undoFix(editor.marks[0]!);
    expect(editor.text).toBe("on kubo ");
    editor.type("n");
    expect(editor.wordsLearned).toEqual(["kubo"]);
  });

  it("learns no typo from undoing on past its fix, or from deleting it afterwards", async () => {
    const editor = new FakeEditor(fakeCorrector({ wrod: "word", goverment: "government" }));
    editor.type("a wrod ");
    await settle();
    expect(editor.text).toBe("a word ");
    editor.undoFix(editor.marks[0]!);
    // Undo takes the typing back next.
    while (editor.text) editor.backspace();
    editor.type("a wrod ");
    await settle();
    expect(editor.text).toBe("a word ");

    editor.type("goverment ");
    editor.undoFix(editor.marks[0]!);
    // Another word's fix is not the user going on.
    await settle();
    expect(editor.text).toBe("a wrod government ");
    expect(editor.wordsLearned).toEqual([]);
  });

  it("the bubble on a fixed word changes it back and remembers it", async () => {
    const editor = new FakeEditor(fakeCorrector({ chekc: "check" }));
    editor.type("chekc this ");
    await settle();
    expect(editor.text).toBe("check this ");
    editor.tapChangeBack(editor.marks[0]!);
    expect(editor.text).toBe("chekc this ");
    expect(editor.marks).toEqual([]);
    editor.type("n");
    expect(editor.wordsLearned).toEqual(["chekc"]);
  });

  it("remembers a word taken back that begins or ends with the fixed one", async () => {
    const editor = new FakeEditor(fakeCorrector({ minio: "mini", kubectl: "ectl" }));
    editor.type("on minio ");
    await settle();
    expect(editor.text).toBe("on mini ");
    expect(editor.backspace()).toBe("reverted");
    editor.type("kubectl ");
    await settle();
    expect(editor.text).toBe("on minio ectl ");
    editor.tapChangeBack(editor.marks[0]!);
    expect(editor.text).toBe("on minio kubectl ");
    expect(editor.marks).toEqual([]);
    editor.type("minio ");
    expect(editor.wordsLearned).toEqual(["minio", "kubectl"]);
    await settle();
    expect(editor.text).toBe("on minio kubectl minio ");
  });

  it("moves the marks with text typed before them and drops one whose word is edited", async () => {
    const editor = new FakeEditor(fakeCorrector({ chekc: "check" }));
    editor.type("chekc ");
    await settle();
    editor.insertAt(0, "so ");
    expect(editor.marks).toEqual([{ start: 3, end: 8, original: "chekc", replacement: "check" }]);
    editor.insertAt(5, "x");
    expect(editor.marks).toEqual([]);
    expect(editor.wordsLearned).toEqual([]);
  });

  it("keeps working while the corrector loads", async () => {
    const editor = new FakeEditor(null);
    editor.type("thsi ");
    await settle();
    expect(editor.text).toBe("thsi ");
  });
});
