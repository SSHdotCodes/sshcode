/**
 * Quotes plain `key: value` scalars that contain `': '`, which Claude and agy accept but YAML rejects.
 * Leaves comments, quoted and flow values, block scalars and YAML structure untouched.
 */
export function quoteColonPlainScalars(frontmatter: string): string {
  return frontmatter.replace(
    /^([\w-]+:[ \t]*)([^\r\n]*)/gm,
    (line, prefix: string, value: string) => {
      const comment = value.search(/[ \t]#/);
      let scalarEnd = comment === -1 ? value.length : comment;
      if (comment !== -1) {
        while (scalarEnd > 0 && (value[scalarEnd - 1] === " " || value[scalarEnd - 1] === "\t")) {
          scalarEnd -= 1;
        }
      }
      const scalar = value.slice(0, scalarEnd);
      if (!/:[ \t]/.test(scalar) || /^(?:["'[\]{}|>&*!#%@`]|[-?:](?:[ \t]|$))/.test(scalar)) {
        return line;
      }
      return `${prefix}${JSON.stringify(scalar)}${value.slice(scalarEnd)}`;
    },
  );
}

/**
 * Quotes every other one-line value YAML could refuse, such as `[issue] [branch]`, `*.ts` or
 * `@name`, as Claude does before it gives up on a header. Values that were lists become text, so
 * use it only after the header failed to parse. Block scalars, quoted values, tags, anchors and
 * trailing comments stay.
 */
export function quoteSpecialValues(frontmatter: string): string {
  return frontmatter.replace(
    /^([\w-]+:[ \t]+)(\S[^\r\n]*)/gm,
    (line, prefix: string, value: string) => {
      const trimmed = value.trimEnd();
      if (
        /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/.test(trimmed) ||
        /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:[ \t]+#.*)?$/.test(trimmed) ||
        /^(?:#|(?:!!?\S*|&\S+)(?:\s|$))/.test(trimmed)
      ) {
        return line;
      }
      const comment = trimmed.search(/[ \t]#/);
      const scalar = comment === -1 ? trimmed : trimmed.slice(0, comment).trimEnd();
      if (!/["'{}[\]*&#!|>%@`]|:[ \t]/.test(scalar)) return line;
      return `${prefix}${JSON.stringify(scalar)}${trimmed.slice(scalar.length)}`;
    },
  );
}
