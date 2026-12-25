/** The tags a chat draws as formatting; the same list as the safety filter of the web chat. */
export const FORMATTING_TAGS: ReadonlySet<string> = new Set(
  (
    "a b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img input ins kbd " +
    "li ol p picture pre q rp rt ruby s samp section source span strike strong sub summary sup " +
    "table tbody td tfoot th thead tr tt ul var"
  ).split(" "),
);

/** Whether a tag without a counterpart is a word (`<name>`, `Promise<T>`) and not formatting. */
export function isPlaceholderTag(tag: string, name: string): boolean {
  // From a comparison: "if a<b and c>d".
  if (/^<[a-z]\s+[^=/]+>$/i.test(tag)) return true;
  if (name === "a") return /^<a\s*\/?>$/i.test(tag);
  // Case counts: `<S>` and `<Table>` name a type or a component, `<s>` and `<table>` are HTML.
  return !FORMATTING_TAGS.has(name) && !/^(?:br|hr|wbr)$/i.test(name) && !tag.includes("=");
}

/** Their content is read as plain text up to the closing tag, or to the end without one. */
const RAW_TEXT_TAG = /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|plaintext)$/;

/** One piece of HTML that a Markdown parser found, and the block or line it stands in. */
export interface HtmlFragment {
  readonly value: string;
  readonly parent: { readonly type?: string };
}

/**
 * The fragments, by their place in the list, that are words an agent wrote without backticks:
 * `<your-key>`, the end of `Promise<T>`, "the <script> tag". No other tag opens or closes them, so
 * read as HTML they would vanish, and some would take the rest of the message with them.
 */
export function placeholderFragments(fragments: ReadonlyArray<HtmlFragment>): ReadonlySet<number> {
  const placeholders = new Set<number>();
  const openTags = new Map<string, Array<number | null>>();
  let rawTextTag: string | undefined;
  for (const [index, { value, parent }] of fragments.entries()) {
    // Raw blocks can contain several tags. Consume whole tags, quoted attributes,
    // and comments so text resembling a closing tag cannot pair a placeholder.
    const tags = /<!--[\s\S]*?(?:-->|$)|<\/?[A-Za-z](?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
    let offset = 0;
    while (rawTextTag !== "plaintext") {
      // Raw text ends at its closing tag even inside comment-looking text.
      const matcher = rawTextTag ? new RegExp(`</${rawTextTag}\\s*>`, "gi") : tags;
      matcher.lastIndex = offset;
      const match = matcher.exec(value);
      if (!match) break;
      const [tag] = match;
      offset = matcher.lastIndex;
      if (rawTextTag) {
        rawTextTag = undefined;
        continue;
      }
      const [, slash, name] = /^<(\/?)([a-z][a-z0-9-]*)/i.exec(tag) ?? [];
      if (!name) continue;
      const key = name.toLowerCase();
      const opened = openTags.get(key);
      const alone = value.trim() === tag && isPlaceholderTag(tag, name) ? index : null;
      if (slash) {
        if (opened?.length) opened.pop();
        else if (alone !== null) placeholders.add(alone);
      } else if (RAW_TEXT_TAG.test(key)) {
        const closing = new RegExp(`</${key}\\s*>`, "i");
        // Inside a sentence, one that closes in another paragraph is just named twice.
        const closers = fragments
          .slice(index + 1)
          .filter((later) => parent.type === "root" || later.parent === parent);
        if (
          closing.test(value.slice(offset)) ||
          closers.some((later) => closing.test(later.value))
        ) {
          rawTextTag = key;
        } else if (value.trimStart().startsWith(tag) && isPlaceholderTag(tag, name)) {
          // Without a closing tag its block reaches to the end of the message.
          placeholders.add(index);
          break;
        } else {
          rawTextTag = key;
        }
      } else if (opened) opened.push(alone);
      else openTags.set(key, [alone]);
    }
  }
  for (const unclosed of openTags.values())
    for (const index of unclosed) if (index !== null) placeholders.add(index);
  return placeholders;
}
