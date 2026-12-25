// Standard apostrophe-free English contractions and casual forms that must never
// be corrupted or have apostrophes inserted ("dont" stays "dont").
export const PROTECTED_CONTRACTIONS: ReadonlySet<string> = new Set([
  "aint",
  "arent",
  "cant",
  "couldnt",
  "couldve",
  "didnt",
  "doesnt",
  "dont",
  "dunno",
  "gonna",
  "gotta",
  "hadnt",
  "hasnt",
  "havent",
  "hed",
  "heres",
  "hows",
  "id",
  "ill",
  "im",
  "isnt",
  "itd",
  "itll",
  "ive",
  "kinda",
  "lets",
  "mightnt",
  "mightve",
  "mustnt",
  "mustve",
  "neednt",
  "nope",
  "ok",
  "okay",
  "shant",
  "shed",
  "shouldnt",
  "shouldve",
  "sorta",
  "thats",
  "theres",
  "theyd",
  "theyll",
  "theyre",
  "theyve",
  "wanna",
  "wasnt",
  "wed",
  "werent",
  "weve",
  "whats",
  "whens",
  "whered",
  "wheres",
  "whod",
  "wholl",
  "whore",
  "whos",
  "whove",
  "whyd",
  "whys",
  "wont",
  "wouldnt",
  "wouldve",
  "ya",
  "yea",
  "yeah",
  "yep",
  "youd",
  "youll",
  "youre",
  "youve",
]);

export type WordCasePattern = "lower" | "capitalized" | "unsupported";

export function classifyWordCase(word: string): WordCasePattern {
  if (word.length < 2) return "unsupported";
  let allLower = true;
  for (let i = 0; i < word.length; i++) {
    const code = word.charCodeAt(i);
    const isLower = code >= 97 && code <= 122;
    const isUpper = code >= 65 && code <= 90;
    if (!isLower && !isUpper) return "unsupported";
    if (i === 0) {
      if (isUpper) allLower = false;
    } else if (isUpper) {
      // ALLCAPS, camelCase, PascalCase, or mixedCase
      return "unsupported";
    }
  }
  return allLower ? "lower" : "capitalized";
}

export function applyCasePattern(word: string, pattern: WordCasePattern): string {
  if (pattern === "capitalized" && word.length > 0) {
    return word[0]!.toUpperCase() + word.slice(1);
  }
  return word;
}

/**
 * Returns true if the word sits at the beginning of the text, after a newline,
 * or after sentence-ending punctuation (., !, ?) plus optional closing quotes/parens and whitespace.
 */
export function isSentenceStart(text: string, wordStart: number): boolean {
  let i = wordStart - 1;
  // Skip opening quotes/parens immediately before the word.
  while (i >= 0 && (text[i] === '"' || text[i] === "'" || text[i] === "(" || text[i] === "[")) {
    i--;
  }
  let sawSpace = false;
  while (i >= 0 && (text[i] === " " || text[i] === "\t")) {
    sawSpace = true;
    i--;
  }
  if (i < 0) return true;
  const ch = text[i]!;
  if (ch === "\n" || ch === "\r") return true;
  if (!sawSpace) return false;
  // Skip closing quotes/parens after sentence-ending punctuation.
  while (i >= 0 && (text[i] === '"' || text[i] === "'" || text[i] === ")" || text[i] === "]")) {
    i--;
  }
  if (i < 0) return true;
  const p = text[i]!;
  return p === "." || p === "!" || p === "?";
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 160;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Checks whether [wordStart, wordEnd) falls inside a fenced code block
 * (``` or ~~~, closed or unclosed) or an inline backtick code span.
 */
export function isInsideCodeSpanOrFence(text: string, wordStart: number, wordEnd: number): boolean {
  const len = text.length;
  let pos = 0;

  while (pos < len && pos < wordEnd) {
    // Check for fenced code block at start of line (up to 3 leading spaces).
    const atLineStart = pos === 0 || text.charCodeAt(pos - 1) === 10;
    if (atLineStart) {
      let lead = pos;
      let spaces = 0;
      while (lead < len && text.charCodeAt(lead) === 32 && spaces < 3) {
        lead++;
        spaces++;
      }
      const fenceChar = lead < len ? text.charCodeAt(lead) : -1;
      if (fenceChar === 96 /* ` */ || fenceChar === 126 /* ~ */) {
        let fenceEnd = lead;
        while (fenceEnd < len && text.charCodeAt(fenceEnd) === fenceChar) {
          fenceEnd++;
        }
        const fenceLen = fenceEnd - lead;
        if (fenceLen >= 3) {
          // For backtick fences, info string cannot contain backticks (CommonMark).
          let lineEnd = text.indexOf("\n", fenceEnd);
          if (lineEnd === -1) lineEnd = len;
          const infoHasBacktick =
            fenceChar === 96 &&
            text.indexOf("`", fenceEnd) !== -1 &&
            text.indexOf("`", fenceEnd) < lineEnd;
          if (!infoHasBacktick) {
            // Find closing fence line.
            let scan = lineEnd < len ? lineEnd + 1 : len;
            let blockEnd = len;
            while (scan < len) {
              let nl = text.indexOf("\n", scan);
              if (nl === -1) nl = len;
              let cStart = scan;
              let cSpaces = 0;
              while (cStart < nl && text.charCodeAt(cStart) === 32 && cSpaces < 3) {
                cStart++;
                cSpaces++;
              }
              let cEnd = cStart;
              while (cEnd < nl && text.charCodeAt(cEnd) === fenceChar) {
                cEnd++;
              }
              if (cEnd - cStart >= fenceLen) {
                // Rest of closing line must be whitespace.
                let rest = cEnd;
                while (
                  rest < nl &&
                  (text.charCodeAt(rest) === 32 ||
                    text.charCodeAt(rest) === 9 ||
                    text.charCodeAt(rest) === 13)
                ) {
                  rest++;
                }
                if (rest === nl) {
                  blockEnd = nl < len ? nl + 1 : len;
                  break;
                }
              }
              scan = nl < len ? nl + 1 : len;
            }
            if (wordStart >= lead && wordStart < blockEnd) {
              return true;
            }
            pos = blockEnd;
            continue;
          }
        }
      }
    }

    // Check for inline backtick code span.
    if (text.charCodeAt(pos) === 96 /* ` */) {
      let tickEnd = pos;
      while (tickEnd < len && text.charCodeAt(tickEnd) === 96) {
        tickEnd++;
      }
      const tickLen = tickEnd - pos;

      // Search for matching run of exact length tickLen.
      let search = tickEnd;
      let closeEnd = -1;
      while (search < len) {
        const nextTick = text.indexOf("`", search);
        if (nextTick === -1) break;
        let runEnd = nextTick;
        while (runEnd < len && text.charCodeAt(runEnd) === 96) {
          runEnd++;
        }
        if (runEnd - nextTick === tickLen) {
          closeEnd = runEnd;
          break;
        }
        search = runEnd;
      }

      if (closeEnd !== -1) {
        if (wordStart >= pos && wordStart < closeEnd) {
          return true;
        }
        pos = closeEnd;
        continue;
      }

      // Unclosed inline backtick: treat as active inline code until end of line
      // (so typing inside an unclosed `code span never gets autocorrected).
      let lineEnd = text.indexOf("\n", tickEnd);
      if (lineEnd === -1) lineEnd = len;
      if (wordStart >= pos && wordStart < lineEnd) {
        return true;
      }
      pos = tickEnd;
      continue;
    }

    pos++;
  }

  return false;
}

const LEADING_WRAPPER_CHARS = new Set(['"', "'", "(", "[", "{", "<", "\u201c", "\u2018"]);
const TRAILING_PUNCT_CHARS = new Set([
  '"',
  "'",
  ")",
  "]",
  "}",
  ">",
  ".",
  ",",
  "!",
  "?",
  ":",
  ";",
  "\u201d",
  "\u2019",
  "\u2026",
]);

const REGULAR_PREFIXES = [
  "un",
  "re",
  "pre",
  "non",
  "sub",
  "auto",
  "multi",
  "semi",
  "anti",
] as const;

// Standard English 2-letter words allowed as correction targets (excludes foreign/obscure
// 2-letter dictionary entries like "de", "ut", "ye", "ex", "lo").
export const VALID_TWO_LETTER_TARGETS: ReadonlySet<string> = new Set([
  "am",
  "an",
  "as",
  "at",
  "be",
  "by",
  "do",
  "go",
  "he",
  "hi",
  "if",
  "in",
  "is",
  "it",
  "me",
  "my",
  "no",
  "of",
  "ok",
  "on",
  "or",
  "so",
  "to",
  "up",
  "us",
  "we",
]);

const CLOSED_CLASS_NO_INFLECTION: ReadonlySet<string> = new Set([
  "their",
  "there",
  "where",
  "these",
  "those",
  "which",
  "while",
  "whose",
  "about",
  "after",
  "again",
  "could",
  "would",
  "should",
  "every",
  "never",
  "under",
  "until",
  "since",
  "other",
  "might",
]);

function hasSimpleInflectedRoot(word: string, dict: ReadonlyMap<string, number>): boolean {
  const len = word.length;
  // Regular plural / 3rd-person singular (-s), excluding accidental doubled -ss (e.g. "fixturess").
  if (len >= 5 && word.endsWith("s") && !word.endsWith("ss") && dict.has(word.slice(0, -1))) {
    return !CLOSED_CLASS_NO_INFLECTION.has(word.slice(0, -1));
  }
  if (len >= 6 && word.endsWith("es") && dict.has(word.slice(0, -2))) {
    return !CLOSED_CLASS_NO_INFLECTION.has(word.slice(0, -2));
  }
  if (len >= 6 && word.endsWith("ed")) {
    const stem2 = word.slice(0, -2);
    const stem1 = word.slice(0, -1);
    if (
      (dict.has(stem2) && !CLOSED_CLASS_NO_INFLECTION.has(stem2)) ||
      (dict.has(stem1) && !CLOSED_CLASS_NO_INFLECTION.has(stem1))
    ) {
      return true;
    }
  }
  if (len >= 7 && word.endsWith("ing")) {
    const stem3 = word.slice(0, -3);
    const stem3e = stem3 + "e";
    if (
      (dict.has(stem3) && !CLOSED_CLASS_NO_INFLECTION.has(stem3)) ||
      (dict.has(stem3e) && !CLOSED_CLASS_NO_INFLECTION.has(stem3e))
    ) {
      return true;
    }
  }
  if (len >= 6 && word.endsWith("ly") && dict.has(word.slice(0, -2))) {
    return !CLOSED_CLASS_NO_INFLECTION.has(word.slice(0, -2));
  }
  if (len >= 7 && word.endsWith("able")) {
    const stem4 = word.slice(0, -4);
    const stem4e = stem4 + "e";
    if (
      (dict.has(stem4) && !CLOSED_CLASS_NO_INFLECTION.has(stem4)) ||
      (dict.has(stem4e) && !CLOSED_CLASS_NO_INFLECTION.has(stem4e))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Recognizes regular English inflections and productive prefixes of known dictionary words
 * (e.g. "hydrogens", "unpinged", "rebased", "scrollable") so missing dictionary inflections
 * are not mistaken for typos.
 */
export function isRegularDictionaryVariant(
  lowerWord: string,
  dict: ReadonlyMap<string, number>,
): boolean {
  if (hasSimpleInflectedRoot(lowerWord, dict)) {
    return true;
  }
  for (let i = 0; i < REGULAR_PREFIXES.length; i++) {
    const prefix = REGULAR_PREFIXES[i]!;
    if (lowerWord.startsWith(prefix)) {
      const stem = lowerWord.slice(prefix.length);
      if (stem.length >= 4 && (dict.has(stem) || hasSimpleInflectedRoot(stem, dict))) {
        return true;
      }
    }
  }
  return false;
}

const PLAIN_WORD = /^\p{Lu}?[\p{Ll}\p{M}]+$/u;
const AROUND_BEFORE = 10;
const AROUND_AFTER = 2;

/**
 * The whole words of a stretch of prose: no code, links, abbreviations or single letters, and no
 * names, which are capitals inside a sentence. `inSentence` says the stretch begins in one.
 */
function plainWords(prose: string, inSentence: boolean): string[] {
  const words: string[] = [];
  let maybeName = inSentence;
  for (const token of prose.replace(/`[^`]*`/g, " ").split(/\s+/)) {
    if (token.length === 0) continue;
    const word = token.replace(/^[^\p{L}]+|[^\p{L}\p{M}]+$/gu, "");
    const isName = maybeName && /^\p{Lu}/u.test(word);
    if (word.length > 1 && PLAIN_WORD.test(word) && !isName) words.push(word);
    maybeName = !/[.!?:]["')\]]*$/.test(token);
  }
  return words;
}

/**
 * Whether at least half of the words around [wordStart, wordEnd) are not English. The dictionary and the
 * model know English only, so in a German or Spanish sentence they would "fix" correct words
 * (gerade -> grade). `isEnglish` answers null for a word that says nothing about the language.
 */
export function isAmongOtherLanguage(
  text: string,
  wordStart: number,
  wordEnd: number,
  isEnglish: (lowerWord: string) => boolean | null,
): boolean {
  // The last word may still be being typed.
  const after = text.slice(wordEnd).replace(/\S+$/, "");
  let english = 0;
  let other = 0;
  for (const word of [
    ...plainWords(text.slice(0, wordStart), false).slice(-AROUND_BEFORE),
    ...plainWords(after, true).slice(0, AROUND_AFTER),
  ]) {
    const answer = isEnglish(word.toLowerCase());
    if (answer === true) english++;
    else if (answer === false) other++;
  }
  return other > 0 && english <= other;
}

const LETTER_OR_MARK = /[\p{L}\p{M}]/u;

/**
 * Checks whether [wordStart, wordEnd) is inside a protected token or context:
 * - code blocks / inline backticks
 * - URLs, emails, domains, file paths
 * - @mentions, /commands, $skills
 * - words attached to digits, underscores, apostrophes, hyphens, slashes, dots
 * - the plain part of a word with other letters ("férence" in "différence")
 */
export function isProtectedContext(text: string, wordStart: number, wordEnd: number): boolean {
  if (wordStart < 0 || wordEnd <= wordStart || wordEnd > text.length) {
    return true;
  }

  if (isInsideCodeSpanOrFence(text, wordStart, wordEnd)) {
    return true;
  }

  if (
    LETTER_OR_MARK.test(text.charAt(wordStart - 1)) ||
    LETTER_OR_MARK.test(text.charAt(wordEnd))
  ) {
    return true;
  }

  // Immediate neighbor checks around [wordStart, wordEnd).
  if (wordStart > 0) {
    const prev = text.charCodeAt(wordStart - 1);
    // Attached to a digit, underscore, apostrophe, slash, backslash, dot, @, $, hyphen, or :
    if (
      isAsciiDigit(prev) ||
      prev === 95 /* _ */ ||
      prev === 39 /* ' */ ||
      prev === 0x2019 /* ’ */ ||
      prev === 47 /* / */ ||
      prev === 92 /* \ */ ||
      prev === 46 /* . */ ||
      prev === 64 /* @ */ ||
      prev === 36 /* $ */ ||
      prev === 45 /* - */ ||
      prev === 58 /* : */ ||
      prev === 126 /* ~ */
    ) {
      return true;
    }
  }
  if (wordEnd < text.length) {
    const next = text.charCodeAt(wordEnd);
    // Attached to a digit, underscore, apostrophe, slash, backslash, @, hyphen, or =
    if (
      isAsciiDigit(next) ||
      next === 95 /* _ */ ||
      next === 39 /* ' */ ||
      next === 0x2019 /* ’ */ ||
      next === 47 /* / */ ||
      next === 92 /* \ */ ||
      next === 64 /* @ */ ||
      next === 45 /* - */ ||
      next === 61 /* = */
    ) {
      return true;
    }
    // Dot followed immediately by non-whitespace (domain, filename, member access: foo.ts, app.t3.codes, a.b)
    if (next === 46 /* . */ && wordEnd + 1 < text.length) {
      const afterDot = text.charCodeAt(wordEnd + 1);
      if (isAsciiLetter(afterDot) || isAsciiDigit(afterDot) || afterDot === 47 || afterDot === 95) {
        return true;
      }
    }
    // Colon followed by // (URL scheme) or word/digit (host:port, scope:name)
    if (next === 58 /* : */ && wordEnd + 1 < text.length) {
      const afterColon = text.charCodeAt(wordEnd + 1);
      if (afterColon === 47 || isAsciiLetter(afterColon) || isAsciiDigit(afterColon)) {
        return true;
      }
    }
  }

  // Expand to the full whitespace-delimited token containing [wordStart, wordEnd).
  let tokenStart = wordStart;
  while (tokenStart > 0 && !isWhitespace(text.charCodeAt(tokenStart - 1))) {
    tokenStart--;
  }
  let tokenEnd = wordEnd;
  while (tokenEnd < text.length && !isWhitespace(text.charCodeAt(tokenEnd))) {
    tokenEnd++;
  }

  const rawToken = text.slice(tokenStart, tokenEnd);

  // Strip balanced outer wrappers like ("word"), [word], "word".
  let innerStart = 0;
  let innerEnd = rawToken.length;
  while (innerStart < innerEnd && LEADING_WRAPPER_CHARS.has(rawToken[innerStart]!)) {
    innerStart++;
  }
  while (innerEnd > innerStart && TRAILING_PUNCT_CHARS.has(rawToken[innerEnd - 1]!)) {
    innerEnd--;
  }
  const core = rawToken.slice(innerStart, innerEnd);

  // @mentions, /commands, $skills, ~/paths, .dotfiles, -flags
  if (core.length > 0) {
    const first = core[0]!;
    if (
      first === "@" ||
      first === "/" ||
      first === "$" ||
      first === "~" ||
      first === "." ||
      first === "-"
    ) {
      return true;
    }
  }

  // URLs, emails, paths, identifiers inside the core token.
  if (
    core.includes("://") ||
    core.includes("@") ||
    core.includes("/") ||
    core.includes("\\") ||
    core.includes("_") ||
    core.startsWith("www.") ||
    core.startsWith("mailto:")
  ) {
    return true;
  }

  // Any digits anywhere in the core token (e.g. v2, gpt4, sha256, localhost:5733).
  for (let i = 0; i < core.length; i++) {
    if (isAsciiDigit(core.charCodeAt(i))) {
      return true;
    }
  }

  // Internal dots inside core (domains, filenames, member accesses like foo.bar, index.ts).
  if (core.includes(".")) {
    return true;
  }

  return false;
}
