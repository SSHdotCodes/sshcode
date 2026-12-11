const PICTOGRAPH_RE = /\p{Extended_Pictographic}/u;
const EMOJI_MODIFIER_RE = /\p{Emoji_Modifier}/u;
const LETTER_OR_MARK_RE = /[\p{L}\p{M}]/u;
const LATIN_SCRIPT_RE = /\p{Script=Latin}/u;
const IDEOGRAPHIC_RE = /\p{Ideographic}/u;
const HIDDEN_OR_CONTROL_RE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u;

// Only the flags Unicode recommends (England, Scotland, Wales): any other tag run could spell
// out hidden ASCII instructions that a model reads but a person never sees.
const RECOMMENDED_SUBDIVISION_FLAGS: ReadonlySet<string> = new Set(["gbeng", "gbsct", "gbwls"]);

/**
 * Finds code-point indices of the recommended emoji subdivision flags: `U+1F3F4` (black flag),
 * the tag characters for gbeng, gbsct or gbwls, then `U+E007F`.
 * Tag characters outside such a sequence are rejected because they smuggle invisible ASCII.
 */
function findValidFlagTagIndices(characters: ReadonlyArray<string>): ReadonlySet<number> {
  const valid = new Set<number>();
  for (let i = 0; i < characters.length; i++) {
    if (characters[i] !== "\u{1F3F4}") continue;
    let j = i + 1;
    while (j < characters.length) {
      const cp = characters[j]!.codePointAt(0)!;
      if (cp >= 0xe0020 && cp <= 0xe007e) {
        j++;
      } else {
        break;
      }
    }
    const tagText = characters
      .slice(i + 1, j)
      .map((tag) => String.fromCodePoint(tag.codePointAt(0)! - 0xe0000))
      .join("");
    if (
      RECOMMENDED_SUBDIVISION_FLAGS.has(tagText) &&
      j < characters.length &&
      characters[j] === "\u{E007F}"
    ) {
      for (let k = i + 1; k <= j; k++) {
        valid.add(k);
      }
      i = j;
    }
  }
  return valid;
}

function isEmojiJoinerOrSelector(characters: ReadonlyArray<string>, index: number): boolean {
  const character = characters[index]!;
  const emojiBefore = () => {
    let previous = index - 1;
    while (
      previous >= 0 &&
      (EMOJI_MODIFIER_RE.test(characters[previous]!) ||
        /[\uFE0E\uFE0F]/u.test(characters[previous]!))
    ) {
      previous--;
    }
    return previous >= 0 && PICTOGRAPH_RE.test(characters[previous]!);
  };
  if (character === "\u200D" && emojiBefore() && PICTOGRAPH_RE.test(characters[index + 1] ?? "")) {
    return true;
  }
  if (
    /[\uFE0E\uFE0F]/u.test(character) &&
    (emojiBefore() ||
      (/[#*0-9]/u.test(characters[index - 1] ?? "") && characters[index + 1] === "\u20E3"))
  ) {
    return true;
  }
  return false;
}

/**
 * True when a code point matched by `HIDDEN_OR_CONTROL_RE` is part of legitimate Unicode text:
 * - Emoji ZWJ / variation selector sequences
 * - Emoji subdivision flag tag sequences (`U+1F3F4`, `U+E0020`–`U+E007E`+, `U+E007F`)
 * - Ideographic variation selectors (`U+E0100`–`U+E01EF`) immediately after `\p{Ideographic}`
 * - `U+200C` (ZWNJ) / `U+200D` (ZWJ) between `[\p{L}\p{M}]` characters (when `allowLatinZwj` is
 *   false, `U+200D` between Latin letters stays flagged on approval cards while non-Latin scripts
 *   like Persian/Indic remain intact).
 */
function isLegitimateFormatChar(
  characters: ReadonlyArray<string>,
  index: number,
  validFlagTags: ReadonlySet<number>,
  options: { readonly allowLatinZwj: boolean },
): boolean {
  if (isEmojiJoinerOrSelector(characters, index)) return true;
  if (validFlagTags.has(index)) return true;
  const character = characters[index]!;
  const cp = character.codePointAt(0)!;
  if (cp >= 0xe0100 && cp <= 0xe01ef) {
    return index > 0 && IDEOGRAPHIC_RE.test(characters[index - 1]!);
  }
  if (character === "\u200C" || character === "\u200D") {
    const prev = characters[index - 1] ?? "";
    const next = characters[index + 1] ?? "";
    if (LETTER_OR_MARK_RE.test(prev) && LETTER_OR_MARK_RE.test(next)) {
      if (
        character === "\u200D" &&
        !options.allowLatinZwj &&
        LATIN_SCRIPT_RE.test(prev) &&
        LATIN_SCRIPT_RE.test(next)
      ) {
        return false;
      }
      return true;
    }
  }
  return false;
}

/** Approval-only annotations. The original string is retained for dispatch. */
export function visibleGuestPrompt(text: string) {
  const characters = [...text];
  const validFlagTags = findValidFlagTagIndices(characters);
  let controlCharacterCount = 0;
  const visible = characters
    .map((character, index) => {
      if (/[\n\r\t]/u.test(character)) return character;
      if (isLegitimateFormatChar(characters, index, validFlagTags, { allowLatinZwj: false })) {
        return character;
      }
      if (!HIDDEN_OR_CONTROL_RE.test(character)) return character;
      controlCharacterCount++;
      return `⟦U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`;
    })
    .join("");
  return { text: visible, controlCharacterCount };
}

/**
 * Strips invisible, bidi, format (`\p{Cf}`), default-ignorable, and control characters from
 * untrusted multiline text (such as a landed continuation draft), while preserving ordinary
 * whitespace (`\n`, `\r`, `\t`), valid emoji ZWJ / variation-selector / subdivision-flag
 * sequences, ZWNJ/ZWJ between letters/marks, and CJK ideographic variation selectors.
 */
export function stripInvisibleAndBidiChars(text: string): string {
  const characters = [...text];
  const validFlagTags = findValidFlagTagIndices(characters);
  return characters
    .filter((character, index) => {
      if (/[\n\r\t]/u.test(character)) return true;
      if (isLegitimateFormatChar(characters, index, validFlagTags, { allowLatinZwj: true })) {
        return true;
      }
      return !HIDDEN_OR_CONTROL_RE.test(character);
    })
    .join("");
}

/**
 * Strips all invisible, bidi, format, default-ignorable, and control characters (including line
 * breaks/tabs) from a single-line untrusted display label such as a peer-supplied branch name or
 * thread title, while preserving legitimate Unicode joiners, flag sequences, and IVS.
 */
export function stripInvisibleAndBidiSingleLine(text: string): string {
  const characters = [...text];
  const validFlagTags = findValidFlagTagIndices(characters);
  return characters
    .filter((character, index) => {
      if (isLegitimateFormatChar(characters, index, validFlagTags, { allowLatinZwj: true })) {
        return true;
      }
      return !HIDDEN_OR_CONTROL_RE.test(character);
    })
    .join("");
}
