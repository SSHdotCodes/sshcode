import { describe, expect, it } from "vite-plus/test";

import {
  createAutocorrectEngine,
  keyboardEditCost,
  parseAutocorrectDictionary,
  type AutocorrectScorer,
} from "./index.ts";

const SAMPLE_DICTIONARY_TEXT = [
  "\uFEFFthe 23135851162",
  "of 13151942776",
  "a 9081174698",
  "and 12997637966",
  "to 12136980858",
  "in 8469404971",
  "is 4705743816",
  "on 3750423199",
  "that 3400031103",
  "with 3183110675",
  "i 3086225277",
  "it 2813163874",
  "not 2633487141",
  "or 2590739907",
  "from 2275595356",
  "out 1200000000",
  "back 488024109",
  "other 450000000",
  "account 350000000",
  "call 345000000",
  "done 310000000",
  "form 201395192",
  "course 180000000",
  "nothing 170000000",
  "checked 95000000",
  "receive 82000000",
  "definitely 75000000",
  "separate 65000000",
  "switched 5245466",
  "nail 16000000",
  "hydrogen 14000000",
  "ping 12000000",
  "unsigned 15000000",
  "model 85000000",
  "middle 90000000",
  "vote 60000000",
  "any 650000000",
  "have 1500000000",
  "ans 2348913",
  "we 1500000000",
  "should 800000000",
  "way 600000000",
  "better 280000000",
  "use 700000000",
  "build 90000000",
  "fast 120000000",
  "check 250000000",
  "looked 60000000",
  "behind 90000000",
  "shelf 13000000",
  "don't 300000",
  "can't 300000",
  "you're 300000",
].join("\n");

function findWord(text: string, word: string, fromIndex = 0) {
  let idx = fromIndex;
  while (idx < text.length) {
    const wordStart = text.indexOf(word, idx);
    if (wordStart === -1) break;
    const before = wordStart > 0 ? text[wordStart - 1]! : " ";
    const after = wordStart + word.length < text.length ? text[wordStart + word.length]! : " ";
    if (!/[a-zA-Z]/.test(before) && !/[a-zA-Z]/.test(after)) {
      return { text, wordStart, wordEnd: wordStart + word.length };
    }
    idx = wordStart + 1;
  }
  const fallback = text.indexOf(word, fromIndex);
  if (fallback === -1) {
    throw new Error(`Word "${word}" not found in "${text}"`);
  }
  return { text, wordStart: fallback, wordEnd: fallback + word.length };
}

function makeFakeScorer(preferences: Readonly<Record<string, number>>): AutocorrectScorer {
  return {
    async logProbs(texts) {
      return texts.map((t) => {
        for (const [needle, score] of Object.entries(preferences)) {
          if (t.includes(needle)) return score;
        }
        return -25;
      });
    },
  };
}

describe("parseAutocorrectDictionary", () => {
  it("strips UTF-8 BOM, keeps pure lowercase alpha entries, and excludes apostrophes", () => {
    const dict = parseAutocorrectDictionary(SAMPLE_DICTIONARY_TEXT);
    expect(dict.get("the")).toBe(23135851162);
    expect(dict.get("switched")).toBe(5245466);
    expect(dict.has("don't")).toBe(false);
    expect(dict.has("can't")).toBe(false);
    expect(dict.has("you're")).toBe(false);
  });
});

describe("keyboardEditCost", () => {
  it("ranks adjacent-key double slips (nacl -> back) cheaper than distant single sub (nacl -> nail)", () => {
    expect(keyboardEditCost("nacl", "back")).toBeLessThan(keyboardEditCost("nacl", "nail"));
    expect(keyboardEditCost("swiycjed", "switched")).toBeLessThan(1.5);
    expect(keyboardEditCost("ot", "it")).toBeLessThan(0.8);
    expect(keyboardEditCost("ot", "to")).toBeLessThan(0.8);
  });
});

describe("createAutocorrectEngine", () => {
  const dictionary = parseAutocorrectDictionary(SAMPLE_DICTIONARY_TEXT);

  it("corrects keyboard-adjacent and context-dependent typos with an LM scorer", async () => {
    const scorer = makeFakeScorer({
      "i switched it back": -7,
      "i switched to back": -15,
      "i switched ot back": -26,
      "i switched it nail": -24,
      "i switched it nacl": -22,
      "i switched to nacl": -25,
      "i switched ot nacl": -30,
      "i swiycjed ot nacl": -44,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    const text1 = "i looked behind the shelf. of course, nothing, i swiycjed ot nacl";
    const fix1 = await engine.correct(findWord(text1, "swiycjed"));
    expect(fix1).not.toBeNull();
    expect(fix1?.replacement).toBe("switched");
    expect(fix1?.confidence).toBeGreaterThan(0.5);

    const text2 = "i looked behind the shelf. of course, nothing, i switched ot nacl";
    const fix2 = await engine.correct(findWord(text2, "ot"));
    expect(fix2).not.toBeNull();
    expect(fix2?.replacement).toBe("it");

    const text3 = "i looked behind the shelf. of course, nothing, i switched it nacl";
    const fix3 = await engine.correct(findWord(text3, "nacl"));
    expect(fix3).not.toBeNull();
    expect(fix3?.replacement).toBe("back");
  });

  it("leaves a word alone that was learned while the model was still reading", async () => {
    const scorer = makeFakeScorer({ "switched it": -8, "swiycjed it": -26 });
    let read = () => {};
    const reading = new Promise<void>((resolve) => {
      read = resolve;
    });
    const engine = createAutocorrectEngine({
      dictionary,
      scorer: {
        ...scorer,
        logProbs: async (texts, signal) => {
          await reading;
          return scorer.logProbs(texts, signal);
        },
      },
    });
    const fix = engine.correct(findWord("swiycjed it", "swiycjed"));
    engine.learnWord("swiycjed");
    read();
    expect(await fix).toBeNull();
  });

  it("recalls edit-distance-3 keyboard typos on long words (length >= 7)", async () => {
    const scorer = makeFakeScorer({
      "i switched it": -8,
      "i seiycjed it": -28,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });
    const fix = await engine.correct(findWord("i seiycjed it", "seiycjed"));
    expect(fix?.replacement).toBe("switched");
  });

  it("preserves case pattern (lowercase & Capitalized) and skips ALLCAPS and camelCase", async () => {
    const scorer = makeFakeScorer({
      "Switched it": -8,
      "Swiycjed it": -26,
      "switched it": -8,
      "swiycjed it": -26,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    const capFix = await engine.correct(findWord("Swiycjed it", "Swiycjed"));
    expect(capFix?.replacement).toBe("Switched");

    const lowerFix = await engine.correct(findWord("swiycjed it", "swiycjed"));
    expect(lowerFix?.replacement).toBe("switched");

    expect(await engine.correct(findWord("SWIYCJED it", "SWIYCJED"))).toBeNull();
    expect(await engine.correct(findWord("swiyCjed it", "swiyCjed"))).toBeNull();
    expect(await engine.correct(findWord("SwiyCjed it", "SwiyCjed"))).toBeNull();
  });

  it("keeps letters-only and never adds apostrophes ('dont' stays 'dont')", async () => {
    const scorer = makeFakeScorer({
      "i done know": -6,
      "i dont know": -20,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    expect(await engine.correct(findWord("i dont know", "dont"))).toBeNull();
    expect(await engine.correct(findWord("youre right", "youre"))).toBeNull();
    expect(await engine.correct(findWord("im here", "im"))).toBeNull();
  });

  it("never touches protected spans: backticks, fenced code blocks, URLs, emails, paths, mentions, commands, skills, digits, underscores", async () => {
    const scorer = makeFakeScorer({
      switched: -5,
      swiycjed: -30,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    const protectedCases: ReadonlyArray<[string, string]> = [
      ["use `swiycjed` here", "swiycjed"],
      ["use ``swiycjed`` here", "swiycjed"],
      ["typing `swiycjed unclosed", "swiycjed"],
      ["```ts\nconst x = swiycjed;\n```", "swiycjed"],
      ["```\nswiycjed", "swiycjed"],
      ["~~~\nswiycjed\n~~~", "swiycjed"],
      ["visit https://example.com/swiycjed now", "swiycjed"],
      ["visit www.swiycjed.com now", "swiycjed"],
      ["mail swiycjed@example.com now", "swiycjed"],
      ["open apps/web/swiycjed/file.ts now", "swiycjed"],
      ["open ./swiycjed now", "swiycjed"],
      ["open ~/swiycjed now", "swiycjed"],
      ["check .swiycjed file", "swiycjed"],
      ["ping @swiycjed please", "swiycjed"],
      ["run /swiycjed please", "swiycjed"],
      ["invoke $swiycjed please", "swiycjed"],
      ["flag --swiycjed please", "swiycjed"],
      ["token swiycjed_foo please", "swiycjed"],
      ["token foo_swiycjed please", "swiycjed"],
      ["token swiycjed2 please", "swiycjed"],
      ["file swiycjed.ts please", "swiycjed"],
    ];

    for (const [text, word] of protectedCases) {
      const fix = await engine.correct(findWord(text, word));
      expect(fix, `Expected protected skip for "${word}" in "${text}"`).toBeNull();
    }

    // Text after a closed code span or fence IS corrected.
    const afterInline = await engine.correct(findWord("use `foo` swiycjed now", "swiycjed"));
    expect(afterInline?.replacement).toBe("switched");

    const afterFence = await engine.correct(findWord("```\ncode\n```\nswiycjed now", "swiycjed"));
    expect(afterFence?.replacement).toBe("switched");

    // Trailing sentence punctuation is NOT treated as a path/domain.
    const beforePeriod = await engine.correct(findWord("i swiycjed.", "swiycjed"));
    expect(beforePeriod?.replacement).toBe("switched");
  });

  it("respects learnWord and personalWords (count >= 2 only)", async () => {
    const scorer = makeFakeScorer({
      switched: -5,
      swiycjed: -30,
      receive: -5,
      recieve: -30,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    // Count 1 is not protected yet.
    engine.setPersonalWords(
      new Map([
        ["swiycjed", 1],
        ["recieve", 2],
      ]),
    );
    expect((await engine.correct(findWord("i swiycjed it", "swiycjed")))?.replacement).toBe(
      "switched",
    );
    expect(await engine.correct(findWord("i recieve it", "recieve"))).toBeNull();

    // Learning a word permanently protects it (case-insensitive).
    engine.learnWord("Swiycjed");
    expect(await engine.correct(findWord("i swiycjed it", "swiycjed"))).toBeNull();
  });

  it("leaves words alone among another language's words, until English is around them again", async () => {
    const withDamage = new Map(dictionary);
    withDamage.set("grade", 30_000_000);
    withDamage.set("fence", 20_000_000);
    const engine = createAutocorrectEngine({ dictionary: withDamage, scorer: null });
    const german = "ich mache das gerade fertig ";
    expect(await engine.correct(findWord(german, "gerade"))).toBeNull();
    // "que" and "la" are frequent on English web pages, but no sign of English.
    withDamage.set("que", 19_386_477);
    withDamage.set("la", 157_960_401);
    withDamage.set("niche", 9_000_000);
    const web = createAutocorrectEngine({ dictionary: new Map(withDamage), scorer: null });
    expect(await web.correct(findWord("quiero que la noche ", "noche"))).toBeNull();
    expect(await web.correct(findWord("quiero que la noche done ", "noche"))).toBeNull();
    // A finished English half before it, and one other word: still English.
    const english = "it is back in the shelf gerade ";
    expect((await engine.correct(findWord(english, "gerade")))?.replacement).toBe("grade");
    // Nor do names make a sentence foreign.
    const names = "it is Björn gerade Müller ";
    expect((await engine.correct(findWord(names, "gerade")))?.replacement).toBe("grade");
    // The user's own words say nothing about the language around them either.
    engine.setPersonalWords(new Map([["agy", 5]]));
    expect((await engine.correct(findWord("agy gerade ", "gerade")))?.replacement).toBe("grade");
    // Nor does the word still being typed.
    expect((await engine.correct(findWord("gerade wi", "gerade")))?.replacement).toBe("grade");
  });

  it("never takes the plain end or start of an accented word for a word", async () => {
    const withFence = new Map(dictionary);
    withFence.set("fence", 20_000_000);
    const engine = createAutocorrectEngine({ dictionary: withFence, scorer: null });
    const text = "back to the différence ";
    const wordStart = text.indexOf("rence");
    expect(
      await engine.correct({ text: text.replace("é", " "), wordStart, wordEnd: wordStart + 5 }),
    ).not.toBeNull();
    expect(await engine.correct({ text, wordStart, wordEnd: wordStart + 5 })).toBeNull();
    expect(engine.needsCheck?.({ text, wordStart, wordEnd: wordStart + 5 })).toBe(false);
  });

  it("runs strictly in dictionary-only mode (scorer: null)", async () => {
    const engine = createAutocorrectEngine({ dictionary, scorer: null });

    // Short OOV words are skipped without an LM.
    expect(await engine.correct(findWord("i switched ot nacl", "ot"))).toBeNull();
    expect(await engine.correct(findWord("i switched ot nacl", "nacl"))).toBeNull();

    // High-confidence unambiguous long transposition is fixed even without an LM.
    const fix = await engine.correct(findWord("i recieve mail", "recieve"));
    expect(fix?.replacement).toBe("receive");

    // Known dictionary words are never touched in dictionary-only mode.
    expect(await engine.correct(findWord("ans the question", "ans"))).toBeNull();
  });

  it("honors AbortSignal and returns null cleanly when scorer fails", async () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const engine = createAutocorrectEngine({
      dictionary,
      scorer: {
        async logProbs() {
          called = true;
          return [-1, -1];
        },
      },
    });

    expect(
      await engine.correct(findWord("i swiycjed it", "swiycjed"), controller.signal),
    ).toBeNull();
    expect(called).toBe(false);

    const failingEngine = createAutocorrectEngine({
      dictionary,
      scorer: {
        async logProbs() {
          throw new Error("worker crashed");
        },
      },
    });
    expect(await failingEngine.correct(findWord("i swiycjed it", "swiycjed"))).toBeNull();
  });

  it("protects regular inflections/prefixes of dictionary words and never collapses 3+ letter words to 1-letter words", async () => {
    const scorer = makeFakeScorer({
      hydrogen: -4,
      hydrogens: -25,
      unsigned: -4,
      unpinged: -25,
      "run a command": -4,
      "run agy command": -25,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    expect(await engine.correct(findWord("two hydrogens bond", "hydrogens"))).toBeNull();
    expect(await engine.correct(findWord("still unpinged today", "unpinged"))).toBeNull();
    expect(await engine.correct(findWord("run agy command", "agy"))).toBeNull();
  });

  it("penalizes extra edits so a single transposition ('modle' -> 'model') beats a 2-edit rival ('middle')", async () => {
    // Reproduces real LM margins: "middle" scores ~3.1 nats higher than "model",
    // yet "model" is a 1-edit transposition (kb=0.65) while "middle" is 2 edits (kb=1.25).
    const scorer = makeFakeScorer({
      "the middle is slow": -10.0,
      "the model is slow": -13.1,
      "the modle is slow": -22.0,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    const fix = await engine.correct(findWord("the modle is slow", "modle"));
    expect(fix?.replacement).toBe("model");
  });

  it("protects dev/tech supplement words and SCOWL US spellings cold, and merges US spellings into full dictionaries", async () => {
    const scorer = makeFakeScorer({
      "the vote config": -5,
      "the vite config": -25,
      "we should analyze the": -6,
      "we should analyz the": -25,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    expect(await engine.correct(findWord("the vite config", "vite"))).toBeNull();
    expect(await engine.correct(findWord("use pnpm and tmux", "pnpm"))).toBeNull();
    expect(await engine.correct(findWord("use pnpm and tmux", "tmux"))).toBeNull();
    // Each is one letter away from a common word: print, strict, upset.
    const near = new Map([...dictionary, ["print", 6e7], ["strict", 3e7], ["upset", 2e7]]);
    const nearEngine = createAutocorrectEngine({ dictionary: near, scorer: null });
    for (const word of ["printf", "struct", "upsert"])
      expect(await nearEngine.correct(findWord(`call ${word} in the`, word))).toBeNull();
    expect(await engine.correct(findWord("we should analyze the", "analyze"))).toBeNull();
    expect(await engine.correct(findWord("the build got canceled", "canceled"))).toBeNull();
    expect(await engine.correct(findWord("modeling is hard", "modeling"))).toBeNull();
    expect(await engine.correct(findWord("check the catalog", "catalog"))).toBeNull();

    // Full-sized dictionaries (>= 1000 entries) automatically index SCOWL US spellings as valid targets.
    const fullDict = new Map(dictionary);
    for (let i = 0; i < 1000; i++) {
      fullDict.set(
        `fillerword${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (Math.floor(i / 26) % 26))}${String.fromCharCode(97 + (Math.floor(i / 676) % 26))}`,
        10_000,
      );
    }
    const fullEngine = createAutocorrectEngine({ dictionary: fullDict, scorer });
    const usFix = await fullEngine.correct(findWord("we should analyz the", "analyz"));
    expect(usFix?.replacement).toBe("analyze");
  });

  it("drops repeated-typo personal words shadowed by a much more frequent 1-edit dictionary word while keeping real personal words", async () => {
    const scorer = makeFakeScorer({
      "the build failed": -6,
      "teh build failed": -26,
      "have any look": -6,
      "have agy look": -26,
      "i have it": -6,
      "i gave it": -26,
      "i jave it": -26,
    });
    const engine = createAutocorrectEngine({ dictionary, scorer });

    engine.setPersonalWords(
      new Map([
        ["the", 500],
        ["teh", 2], // 1 transposition from "the", ratio 250 >= 150 -> NOT protected
        ["any", 227],
        ["agy", 32], // ratio 7.1 < 150 (and non-adjacent) -> protected
        ["have", 500],
        ["jave", 2], // adjacent sub (j/h), ratio 250 >= 150 -> NOT protected
      ]),
    );

    expect((await engine.correct(findWord("teh build failed", "teh")))?.replacement).toBe("the");
    expect(await engine.correct(findWord("have agy look", "agy"))).toBeNull();
    expect((await engine.correct(findWord("i jave it", "jave")))?.replacement).toBe("have");

    // Once count rises enough that ratio < 150, protection resumes.
    engine.setPersonalWords(
      new Map([
        ["have", 500],
        ["jave", 5], // ratio 100 < 150 -> protected
      ]),
    );
    expect(await engine.correct(findWord("i jave it", "jave"))).toBeNull();

    // Explicit user undo via learnWord still overrides the personal-word typo ratio.
    engine.setPersonalWords(
      new Map([
        ["the", 500],
        ["teh", 2],
      ]),
    );
    engine.learnWord("teh");
    expect(await engine.correct(findWord("teh build failed", "teh"))).toBeNull();
  });

  it("fixes unambiguous 4-letter common typos like 'tham' -> 'than' even in dictionary-only mode", async () => {
    const dictWithThan = new Map(dictionary);
    dictWithThan.set("than", 502_609_275);
    dictWithThan.set("them", 403_000_411);
    dictWithThan.set("thai", 13_726_171);

    const dictOnly = createAutocorrectEngine({ dictionary: dictWithThan, scorer: null });
    const fix = await dictOnly.correct(findWord("way better tham before", "tham"));
    expect(fix?.replacement).toBe("than");
  });

  it("fixes rare real-word typos gated by personalWords while skipping common dictionary words", async () => {
    const dictWithRare = new Map(dictionary);
    dictWithRare.set("ane", 737_466);
    dictWithRare.set("thar", 274_331);
    dictWithRare.set("their", 782_849_411);

    const scorer = makeFakeScorer({
      "fast and reliable": -6,
      "fast ane reliable": -24,
      "check that file": -6,
      "check thar file": -24,
      "check their file": -6,
      "check theired file": -24,
    });
    const engine = createAutocorrectEngine({ dictionary: dictWithRare, scorer });
    engine.setPersonalWords(
      new Map([
        ["and", 5000],
        ["that", 2000],
        ["their", 400],
        ["account", 300],
      ]),
    );

    expect((await engine.correct(findWord("fast ane reliable", "ane")))?.replacement).toBe("and");
    expect((await engine.correct(findWord("check thar file", "thar")))?.replacement).toBe("that");
    // Closed-class "their" + "ed" is not a regular inflection.
    expect((await engine.correct(findWord("check theired file", "theired")))?.replacement).toBe(
      "their",
    );
    // Common in-dictionary words are skipped synchronously via needsCheck / isWordAlwaysSkipped.
    expect(engine.needsCheck?.(findWord("check the account now", "account"))).toBe(false);
    expect(engine.isWordAlwaysSkipped?.("account")).toBe(true);
    expect(engine.needsCheck?.(findWord("fast ane reliable", "ane"))).toBe(true);
    expect(engine.needsCheck?.(findWord("way better tham before", "tham"))).toBe(true);
  });

  it("never rewrites 2-letter words into non-English 2-letter dictionary tokens like 'de'", async () => {
    const dictWithDe = new Map(dictionary);
    dictWithDe.set("de", 900_000_000);
    const scorer = makeFakeScorer({
      "ask de smith": -5,
      "ask dr smith": -25,
    });
    const engine = createAutocorrectEngine({ dictionary: dictWithDe, scorer });
    expect(await engine.correct(findWord("ask dr smith", "dr"))).toBeNull();
  });
});
