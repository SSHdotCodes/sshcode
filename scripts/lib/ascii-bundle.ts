import { parseSync } from "vite-plus";

const NON_ASCII = /[^\0-\x7f]/;
const NON_ASCII_RUN = /[^\0-\x7f]+/g;
const TAGGED_TEMPLATE = /[\w$)\]]\s*`/;

const escapeUnit = (unit: string) => `u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`;

/**
 * Writes every character outside ASCII as `\uXXXX`. Valid in strings, untagged
 * templates, regular expressions, comments and identifiers; `inlineRawText`
 * takes such characters out of tagged templates first.
 */
export const toAscii = (code: string): string =>
  code.replace(/(\\*)([^\0-\x7f])/g, (_match, backslashes: string, unit: string) =>
    // An odd backslash already escapes the character: `\—` means the same as `—`.
    backslashes.length % 2 === 1
      ? backslashes + escapeUnit(unit)
      : `${backslashes}\\${escapeUnit(unit)}`,
  );

interface TaggedTemplate {
  readonly type: string;
  readonly tag: { readonly start: number; readonly end: number };
  readonly quasi: {
    readonly quasis: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  };
}

const taggedTemplates = (node: unknown, found: Array<TaggedTemplate>) => {
  if (Array.isArray(node)) {
    for (const child of node) taggedTemplates(child, found);
  } else if (typeof node === "object" && node !== null) {
    if ("type" in node && node.type === "TaggedTemplateExpression") {
      found.push(node as unknown as TaggedTemplate);
    }
    for (const child of Object.values(node)) taggedTemplates(child, found);
  }
  return found;
};

/**
 * `String.raw` sees the text as written, so an escape there would change it.
 * Moves such characters into `${"…"}`, which reads the same. Other tags may
 * treat a value differently from text (SQL binds it), so those stop the build.
 */
export const inlineRawText = (code: string, id: string): string | undefined => {
  if (!NON_ASCII.test(code) || !TAGGED_TEMPLATE.test(code)) return undefined;
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const template of taggedTemplates(parseSync(id, code).program, [])) {
    const raw = code.slice(template.tag.start, template.tag.end) === "String.raw";
    for (const { start, end } of template.quasi.quasis) {
      const text = code.slice(start, end);
      if (!NON_ASCII.test(text)) continue;
      if (!raw) throw new Error(`${id}: write non-ASCII text in a tagged template as an escape.`);
      edits.push({
        start,
        end,
        text: text.replace(NON_ASCII_RUN, (run) => `\${${JSON.stringify(run)}}`),
      });
    }
  }
  if (edits.length === 0) return undefined;
  return edits
    .sort((a, b) => b.start - a.start)
    .reduce((out, edit) => out.slice(0, edit.start) + edit.text + out.slice(edit.end), code);
};

/**
 * Keeps the bundle ASCII. V8 stores a source file with one character outside
 * Latin-1 at two bytes per character for as long as the program runs, which
 * doubled the server's 18 MB main file.
 */
export const asciiBundle = () => ({
  name: "ascii-bundle",
  transform: {
    filter: { id: /\.[cm]?[jt]sx?$/, code: NON_ASCII },
    handler(code: string, id: string) {
      const inlined = inlineRawText(code, id);
      // No line moves, so the module's own source map still fits.
      return inlined === undefined ? undefined : { code: inlined, map: null };
    },
  },
  // Lines stay where they are, so the source maps made before this still fit.
  generateBundle(
    _options: unknown,
    bundle: Record<string, { type: "chunk"; code: string } | { type: "asset" }>,
  ) {
    for (const output of Object.values(bundle)) {
      if (output.type === "chunk") output.code = toAscii(output.code);
    }
  },
});
