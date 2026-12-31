// @vitest-environment jsdom
import { Editor, Extension } from "@tiptap/core";
import { undo } from "@tiptap/pm/history";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  ComposerAutocorrectExtension,
  composerAutocorrectKey,
  findWordBefore,
  isLettersOnlyFix,
  type ComposerAutocorrectRequest,
  type ComposerAutocorrector,
} from "./composerAutocorrect";
import { groupUndoByChangeKind, type ComposerChangeKind } from "~/composer-undo-grouping";

/** The composer's undo grouping: a new step whenever the kind of change switches. */
const UndoGrouping = Extension.create<
  Record<string, never>,
  { previous: ComposerChangeKind | null }
>({
  name: "test-undo-grouping",
  addStorage: () => ({ previous: null }),
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupUndoByChangeKind(
      transaction,
      this.storage.previous,
      this.editor.state.selection,
    );
    next(transaction);
  },
});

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

let editor: Editor;
let wordsLearned: string[];

function mount(corrector: ComposerAutocorrector | null) {
  wordsLearned = [];
  const element = document.createElement("div");
  document.body.append(element);
  editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({ undoRedo: { newGroupDelay: 1000 } }),
      UndoGrouping,
      ComposerAutocorrectExtension.configure({
        getCorrector: () => corrector,
        onWordLearned: (word) => wordsLearned.push(word),
      }),
    ],
    content: "<p></p>",
  });
  editor.storage.composerAutocorrect.enabled = true;
  editor.commands.focus("end");
  return editor;
}

/** Types like ProseMirror does: handleTextInput first, then the default insert. */
function type(text: string) {
  for (const character of text) {
    const view = editor.view;
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (handler) =>
      handler(view, from, to, character, () => view.state.tr.insertText(character, from, to)),
    );
    if (!handled) view.dispatch(view.state.tr.insertText(character, from, to));
  }
}

function press(key: string, init: KeyboardEventInit = {}) {
  const view = editor.view;
  const event = new KeyboardEvent("keydown", { key, cancelable: true, ...init });
  return view.someProp("handleKeyDown", (handler) => handler(view, event)) ?? false;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

afterEach(() => {
  editor?.destroy();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("isLettersOnlyFix", () => {
  it("allows letter changes that keep the case pattern", () => {
    expect(isLettersOnlyFix("swiycjed", "switched")).toBe(true);
    expect(isLettersOnlyFix("Teh", "The")).toBe(true);
  });

  it("refuses capitals, punctuation, apostrophes and spacing", () => {
    expect(isLettersOnlyFix("teh", "The")).toBe(false);
    expect(isLettersOnlyFix("dont", "don't")).toBe(false);
    expect(isLettersOnlyFix("don't", "do'nt")).toBe(false);
    expect(isLettersOnlyFix("don't", "dont")).toBe(false);
    expect(isLettersOnlyFix("acommodate", "accommodate")).toBe(true);
    expect(isLettersOnlyFix("ofthe", "of the")).toBe(false);
    expect(isLettersOnlyFix("nacl", "back.")).toBe(false);
    expect(isLettersOnlyFix("NACL", "BACK")).toBe(false);
    expect(isLettersOnlyFix("same", "same")).toBe(false);
  });

  it("lets letters change on either side of an apostrophe that stays put", () => {
    expect(isLettersOnlyFix("goverment's", "government's")).toBe(true);
    expect(isLettersOnlyFix("they'r", "they're")).toBe(true);
    expect(isLettersOnlyFix("would'nt", "wouldn't")).toBe(false);
  });
});

describe("ComposerAutocorrectExtension", () => {
  it("finds only the last word after a long token, keeping apostrophes inside it", () => {
    mount(null);
    const token = "a".repeat(20_000);
    const check = (text: string) => {
      editor.commands.setContent(`<p>${text}</p>`);
      return findWordBefore(editor.state, text.length + 1);
    };
    expect(check(`${token}.`)).toBeNull();
    expect(check(`${token}. ''a''`)).toBeNull();
    expect(check(`${token}. ''it's''`)).toEqual({
      from: token.length + 5,
      to: token.length + 9,
      word: "it's",
    });
  });

  it("fixes the word a space finishes and underlines it", async () => {
    mount(fakeCorrector({ swiycjed: "switched" }));
    type("i swiycjed ");
    await settle();
    expect(editor.getText()).toBe("i switched ");
    expect(editor.view.dom.querySelector(".composer-autocorrected")?.textContent).toBe("switched");
    expect(editor.state.selection.head).toBe(editor.state.doc.content.size - 1);
  });

  it("says so from the first letter somebody types, unless fixing is off", () => {
    const typing = vi.fn();
    mount({ ...fakeCorrector({}), typing });
    editor.storage.composerAutocorrect.enabled = false;
    type("a");
    expect(typing).not.toHaveBeenCalled();
    editor.storage.composerAutocorrect.enabled = true;
    type("b");
    expect(typing).toHaveBeenCalledOnce();
  });

  it("looks at the previous kept word again once the next word is known", async () => {
    const corrector = fakeCorrector({ swiycjed: "switched", nacl: "back" }, { ot: "it" });
    mount(corrector);
    type("i swiycjed ot nacl ");
    await settle();
    await settle();
    expect(editor.getText()).toBe("i switched it back ");
  });

  it("checks the last word again once a second look fixed the word before it", async () => {
    // "nacl" only reads as "back" after "ot" became "it".
    const corrector = fakeCorrector({ swiycjed: "switched" }, { ot: "it" });
    const fixesBack: ComposerAutocorrector = {
      learnWord: corrector.learnWord,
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
        return corrector.correct(request);
      },
    };
    mount(fixesBack);
    type("i swiycjed ot nacl ");
    for (let round = 0; round < 4; round++) await settle();
    expect(editor.getText()).toBe("i switched it back ");
  });

  it.each(["paragraph", "list item"])("fixes the last word of a line: a %s", async (kind) => {
    mount(fakeCorrector({ swtich: "switch", thsi: "this" }));
    if (kind === "list item") editor.commands.toggleBulletList();
    type("we swtich");
    if (kind === "list item") editor.commands.splitListItem("listItem");
    else editor.commands.splitBlock();
    await settle();
    const lines = () => editor.getText({ blockSeparator: "|" }).split("|").filter(Boolean);
    expect(lines()).toEqual(["we switch"]);
    // Splitting a line in its middle finishes the word before the caret all the same.
    type("thsi one");
    editor.commands.setTextSelection(editor.state.selection.head - 4);
    editor.commands.splitBlock();
    await settle();
    expect(lines()).toEqual(["we switch", "this", " one"]);
  });

  it("leaves code in a typed fence alone where the fence stays plain text", async () => {
    mount(fakeCorrector({ cosnt: "const", swtich: "switch" }));
    // As in the composer's plain mode, which has no code blocks.
    for (const [index, line] of ["```js", "cosnt x = 1 ", "```", "swtich back"].entries()) {
      if (index > 0) editor.commands.splitBlock();
      editor.view.dispatch(editor.state.tr.insertText(line.slice(0, 2)));
      type(line.slice(2));
    }
    await settle();
    expect(editor.getText({ blockSeparator: "|" })).toBe("```js|cosnt x = 1 |```|switch back");
  });

  it("decides a short word only once the next word is known", async () => {
    const corrector = fakeCorrector({}, { ot: "it" });
    mount(corrector);
    type("i ot ");
    await settle();
    expect(corrector.calls).toHaveLength(0);
    expect(editor.getText()).toBe("i ot ");
    type("back ");
    await settle();
    await settle();
    expect(editor.getText()).toBe("i it back ");
  });

  it("also looks at a word that only short words follow, once each", async () => {
    const corrector = fakeCorrector({}, { ot: "to", wierdd: "weird" });
    mount(corrector);
    for (const word of [
      "i ",
      "want ",
      "ot ",
      "do ",
      "it ",
      "now ",
      "wierdd ",
      "as ",
      "it ",
      "is ",
    ]) {
      type(word);
      await settle();
    }
    await settle();
    expect(editor.getText()).toBe("i want to do it now weird as it is ");
    const looks = corrector.calls.map(({ text, wordStart, wordEnd }) =>
      text.slice(wordStart, wordEnd),
    );
    expect(looks.filter((word) => word === "ot")).toHaveLength(1);
    expect(looks.filter((word) => word === "wierdd")).toHaveLength(2);
  });

  it("looks at every waiting word when typing is faster than the answers", async () => {
    const corrector = fakeCorrector({}, { ot: "to", wierdd: "weird", tge: "the" });
    mount({
      learnWord: corrector.learnWord,
      correct: async (request) => {
        await settle();
        return corrector.correct(request);
      },
    });
    type("i want ot do wierdd as it is in tge end of it now ");
    await vi.waitFor(() =>
      expect(editor.getText()).toBe("i want to do weird as it is in the end of it now "),
    );
  });

  it("never sends words in inline code", async () => {
    const corrector = fakeCorrector({ thsi: "this" });
    mount(corrector);
    editor.commands.insertContent("<code>thsi</code>");
    type(" ");
    await settle();
    expect(editor.getText()).toBe("thsi ");
    expect(corrector.calls).toHaveLength(0);
  });

  it("ignores fixes that would change capitals or punctuation", async () => {
    mount(fakeCorrector({ thsi: "This", dont: "don't" }));
    type("thsi dont ");
    await settle();
    expect(editor.getText()).toBe("thsi dont ");
  });

  it("does nothing while the setting is off", async () => {
    const corrector = fakeCorrector({ thsi: "this" });
    mount(corrector);
    editor.storage.composerAutocorrect.enabled = false;
    type("thsi ");
    await settle();
    expect(editor.getText()).toBe("thsi ");
    expect(corrector.calls).toHaveLength(0);
  });

  it("looks again at a kept word once the next one is typed, but not at one that can never change", async () => {
    const asked: string[] = [];
    mount({
      learnWord: () => {},
      correct: async ({ text, wordStart, wordEnd }) => {
        const word = text.slice(wordStart, wordEnd);
        asked.push(word);
        return word === "good" ? "skipped" : null;
      },
    });
    type("good ");
    await settle();
    type("wierdd ");
    await settle();
    type("good ");
    await settle();
    expect(asked).toEqual(["good", "wierdd", "good", "wierdd"]);
  });

  it("leaves the word alone when the caret went back into it", async () => {
    let release: (() => void) | undefined;
    const base = fakeCorrector({ thsi: "this" });
    const corrector: ComposerAutocorrector = {
      learnWord: base.learnWord,
      correct: (request) =>
        new Promise((resolve) => {
          release = () => void base.correct(request).then(resolve);
        }),
    };
    mount(corrector);
    type("thsi ");
    editor.commands.setTextSelection(3);
    release?.();
    await settle();
    expect(editor.getText()).toBe("thsi ");
  });

  it("drops a pending fix when the word is edited before it arrives", async () => {
    let release: (() => void) | undefined;
    const base = fakeCorrector({ thsi: "this" });
    mount({
      learnWord: base.learnWord,
      correct: (request) =>
        new Promise((resolve) => {
          release = () => void base.correct(request).then(resolve);
        }),
    });
    type("thsi ");
    editor.view.dispatch(editor.state.tr.insertText("x", 2, 2));
    release?.();
    await settle();
    expect(editor.getText()).toBe("txhsi ");
  });

  it("waits with a fix while an accent, a Japanese word or live dictation is being composed", async () => {
    mount(fakeCorrector({ thsi: "this" }));
    type("thsi ");
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    await settle();
    // Redrawing the line now would make the browser start the composed text over, twice in the box.
    expect(editor.getText()).toBe("thsi ");
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await vi.waitFor(() => expect(editor.getText()).toBe("this "));
  });

  it("keeps checking words when the editor ends composition without a browser event", async () => {
    mount(fakeCorrector({ thsi: "this", agyy: "any" }));
    type("thsi ");
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    await settle();
    expect(editor.getText()).toBe("thsi ");
    // ProseMirror ends composition itself when formatting changes.
    editor.commands.toggleBold();
    expect(editor.view.composing).toBe(false);
    type("agyy ");
    await vi.waitFor(() => expect(editor.getText()).toBe("this any "));
  });

  it("Backspace right after a fix changes it back and remembers the word", async () => {
    const corrector = fakeCorrector({ agyy: "any" });
    mount(corrector);
    type("use agyy ");
    await settle();
    expect(editor.getText()).toBe("use any ");
    expect(press("Backspace")).toBe(true);
    expect(editor.getText()).toBe("use agyy ");
    expect(corrector.learned).toEqual(["agyy"]);
    expect(wordsLearned).toEqual(["agyy"]);
    // Remembered: the same word is left alone next time.
    type("agyy ");
    await settle();
    expect(editor.getText()).toBe("use agyy agyy ");
  });

  it("puts the typed word back when it turns out to be part of a name", async () => {
    const corrector = fakeCorrector({ minio: "mini", postgrs: "postgres" });
    mount(corrector);
    type("open minio.");
    await settle();
    expect(editor.getText()).toBe("open mini.");
    type("local");
    expect(editor.getText()).toBe("open minio.local");
    type(" and postgrs:");
    await settle();
    type("16");
    expect(editor.getText()).toBe("open minio.local and postgrs:16");
    // It was a name, not a fix the user turned down.
    expect(corrector.learned).toEqual([]);
  });

  it("does not fix a word that became a name while it was checked", async () => {
    mount(fakeCorrector({ minio: "mini", thsi: "this" }));
    type("open minio.lo");
    await settle();
    expect(editor.getText()).toBe("open minio.lo");
    type(" thsi. Then");
    await settle();
    expect(editor.getText()).toBe("open minio.lo this. Then");
  });

  it("Backspace after more typing deletes normally", async () => {
    mount(fakeCorrector({ thsi: "this" }));
    type("thsi ");
    await settle();
    type("c");
    expect(press("Backspace")).toBe(false);
  });

  it("Cmd+Z undoes just the fix and remembers the word", async () => {
    const corrector = fakeCorrector({ kubo: "kudos" });
    mount(corrector);
    type("on kubo ");
    await settle();
    expect(editor.getText()).toBe("on kudos ");
    undo(editor.state, editor.view.dispatch);
    expect(editor.getText()).toBe("on kubo ");
    // Going on with it is what says the word is right.
    type("n");
    expect(corrector.learned).toEqual(["kubo"]);
    expect(wordsLearned).toEqual(["kubo"]);
  });

  it("remembers a word taken back with Cmd+Z when the message goes out with it", async () => {
    const corrector = fakeCorrector({ kubo: "cubic" });
    mount(corrector);
    type("on kubo.");
    await settle();
    undo(editor.state, editor.view.dispatch);
    editor.commands.clearContent();
    expect(corrector.learned).toEqual(["kubo"]);
  });

  it("learns no typo from undoing on past its fix, or from deleting it afterwards", async () => {
    const corrector = fakeCorrector({ wrod: "word", swtich: "switch" });
    mount(corrector);
    type("a wrod ");
    await settle();
    type("more swtich ");
    await settle();
    expect(editor.getText()).toBe("a word more switch ");
    while (undo(editor.state, editor.view.dispatch));
    expect(editor.getText()).toBe("");
    type("a wrod ");
    await settle();
    expect(editor.getText()).toBe("a word ");

    undo(editor.state, editor.view.dispatch);
    expect(editor.getText()).toBe("a wrod ");
    const end = editor.state.selection.head;
    editor.view.dispatch(editor.state.tr.delete(end - 1, end));
    editor.view.dispatch(editor.state.tr.delete(end - 4, end - 1));
    type("ord ");
    await settle();
    expect(editor.getText()).toBe("a word ");
    expect(corrector.learned).toEqual([]);
  });

  it("learns no typo the user then mends by hand, or that another draft replaces", async () => {
    const corrector = fakeCorrector({ loked: "locked" });
    mount(corrector);
    type("i loked ");
    await settle();
    undo(editor.state, editor.view.dispatch);
    expect(editor.getText()).toBe("i loked ");
    // "locked" was the wrong fix: "looked" was meant.
    editor.view.dispatch(editor.state.tr.insertText("o", 5));
    expect(editor.getText()).toBe("i looked ");
    expect(corrector.learned).toEqual([]);

    editor.commands.setContent("<p></p>");
    editor.commands.focus("end");
    type("i loked ");
    await settle();
    undo(editor.state, editor.view.dispatch);
    editor.commands.setContent("<p>an older message, longer than this one</p>");
    expect(corrector.learned).toEqual([]);
  });

  it("clicking a fixed word offers the original back", async () => {
    const corrector = fakeCorrector({ chekc: "check" });
    mount(corrector);
    vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);
    vi.spyOn(editor.view, "coordsAtPos").mockReturnValue({
      left: 10,
      right: 20,
      top: 40,
      bottom: 50,
    });
    type("chekc ");
    await settle();
    const view = editor.view;
    view.someProp("handleClick", (handler) => handler(view, 2, new MouseEvent("click")));
    expect(composerAutocorrectKey.getState(view.state)?.open).not.toBeNull();
    const bubble = document.querySelector<HTMLButtonElement>(".composer-autocorrect-undo");
    expect(bubble?.classList.contains("hidden")).toBe(false);
    expect(bubble?.textContent).toBe("chekc");
    bubble?.click();
    expect(editor.getText()).toBe("chekc ");
    expect(corrector.learned).toEqual(["chekc"]);
    expect(bubble?.classList.contains("hidden")).toBe(true);
  });

  it("keeps working while the corrector loads", async () => {
    mount(null);
    type("thsi ");
    await settle();
    expect(editor.getText()).toBe("thsi ");
  });

  it("times out a stalled check so later words still get checked", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const stalledThenHealthy: ComposerAutocorrector = {
      learnWord: () => {},
      correct: async (request, signal) => {
        calls += 1;
        if (calls === 1) {
          return new Promise(() => {
            signal?.addEventListener("abort", () => {});
          });
        }
        const word = request.text.slice(request.wordStart, request.wordEnd);
        if (word === "swiycjed") {
          return {
            start: request.wordStart,
            end: request.wordEnd,
            original: word,
            replacement: "switched",
            confidence: 0.99,
          };
        }
        return null;
      },
    };
    try {
      mount(stalledThenHealthy);
      type("nacl swiycjed ");
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.runAllTimersAsync();
      expect(editor.getText()).toBe("nacl switched ");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not split accented German, French, or Spanish words into ASCII fragments", async () => {
    const seen: string[] = [];
    const spyCorrector: ComposerAutocorrector = {
      learnWord: () => {},
      correct: async (request) => {
        const word = request.text.slice(request.wordStart, request.wordEnd);
        seen.push(word);
        const fixes: Record<string, string> = {
          glich: "glitch",
          ber: "her",
          ais: "is",
          ata: "at",
          tude: "tune",
          swiycjed: "switched",
        };
        const replacement = fixes[word];
        return replacement
          ? {
              start: request.wordStart,
              end: request.wordEnd,
              original: word,
              replacement,
              confidence: 0.99,
            }
          : null;
      },
    };
    mount(spyCorrector);
    type("möglich über français piñata e\u0301tude (swiycjed) ");
    await settle();
    expect(editor.getText()).toBe("möglich über français piñata e\u0301tude (switched) ");
    expect(seen).toEqual(["swiycjed"]);
  });
});
