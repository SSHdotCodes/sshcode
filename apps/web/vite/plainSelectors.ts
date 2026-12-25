import type { Plugin } from "vite-plus";

/*
 * Tailwind's `*:`, `**:`, `space-y-*` and `divide-*` classes, and nesting that the build
 * flattens, arrive as `:is(.x > *)`, `:where(.x > …)` and `:is(button.x, a.x):hover`. Chrome
 * cannot tell from such a wrapper which class the rule needs, so it tries the rule on every
 * element of the page. About 200 of them took 40% of each style pass. The same selectors
 * without the wrapper match the same elements with the same priority and are ruled out early.
 */

/** Where the string that opens at `at` ends; an unescaped quote closes it. */
function endOfString(text: string, at: number): number {
  let index = at + 1;
  while (index < text.length && text[index] !== text[at]) index += text[index] === "\\" ? 2 : 1;
  return index;
}

/** Calls `visit` for each character outside strings, brackets and escapes. */
function eachTopLevel(selector: string, visit: (char: string, index: number) => void) {
  let depth = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index]!;
    if (char === "\\") index += 1;
    else if (char === '"' || char === "'") index = endOfString(selector, index);
    else if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") {
      depth -= 1;
      if (depth === 0) visit(char, index);
    } else if (depth === 0) visit(char, index);
  }
}

function splitList(selectors: string): ReadonlyArray<string> {
  const parts: string[] = [];
  let from = 0;
  eachTopLevel(selectors, (char, index) => {
    if (char !== ",") return;
    parts.push(selectors.slice(from, index).trim());
    from = index + 1;
  });
  parts.push(selectors.slice(from).trim());
  return parts;
}

/** Splits `a > b c` into `a > b`, ` ` and `c`. */
function splitLastCombinator(selector: string) {
  let start = -1;
  let end = -1;
  eachTopLevel(selector, (char, index) => {
    if (!/[\s>+~]/.test(char)) return;
    if (index !== end) start = index;
    end = index + 1;
  });
  if (start <= 0) return null;
  return {
    left: selector.slice(0, start),
    combinator: selector.slice(start, end).trim() || " ",
    right: selector.slice(end),
  };
}

const NAME = String.raw`(?:\\.|[\w-])+`;
/** One tag with classes, attributes and plain states: nothing a browser could refuse to read. */
const SIMPLE = new RegExp(
  String.raw`^([a-z][a-z0-9]*)?((?:\.${NAME}|\[[\w-]+(?:=(?:"[^"\\]*"|[\w-]+))?\]|:(?:enabled|disabled|hover|focus-visible))+)$`,
);

/** The priority of a simple selector, or null for any other. */
function priorityOf(selector: string): string | null {
  const match = SIMPLE.exec(selector);
  if (match === null) return null;
  const parts = match[2]!.match(new RegExp(String.raw`\.${NAME}|\[[^\]]*\]|:[a-z-]+`, "g"));
  return `${parts?.length ?? 0}:${match[1] === undefined ? 0 : 1}`;
}

/** The same selector, as one or more, without the `:is()` or `:where()` it begins with. */
export function plainSelector(selector: string): ReadonlyArray<string> {
  const wrapper = /^:(is|where)\(/.exec(selector);
  if (wrapper === null) return [selector];
  let end = -1;
  eachTopLevel(selector, (char, index) => {
    if (end === -1 && char === ")") end = index;
  });
  const inner = splitList(selector.slice(wrapper[0].length, end));
  const rest = selector.slice(end + 1);
  if (inner.length > 1) {
    // `:is()` lends every part the priority of its strongest one, so only equals can part.
    const priorities = new Set(inner.map(priorityOf));
    return wrapper[1] === "is" && priorities.size === 1 && !priorities.has(null)
      ? inner.map((part) => part + rest)
      : [selector];
  }
  const parts = splitLastCombinator(inner[0]!);
  if (parts === null) return [selector];
  const { left, combinator, right } = parts;
  if (wrapper[1] === "where") return [`:where(${left})${combinator}:where(${right})${rest}`];
  if (right[0] !== "*") return [selector];
  const states = right.slice(1) + rest;
  return [`${left}${combinator}${/^[:.[]/.test(states) ? states : `*${states}`}`];
}

/** Rewrites the rules of a built stylesheet. Rules inside another rule are relative and stay. */
export function plainSelectors(css: string): string {
  let output = "";
  let copied = 0;
  let preludeStart = 0;
  // Per open block, whether a rule directly in it stands on its own.
  const blocks: boolean[] = [];
  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];
    if (char === "\\") index += 1;
    else if (char === '"' || char === "'") index = endOfString(css, index);
    else if (char === "/" && css[index + 1] === "*") {
      index = css.indexOf("*/", index + 2) + 1;
      if (index === 0) break;
      if (css.slice(preludeStart, index).trimStart().startsWith("/*")) preludeStart = index + 1;
    } else if (char === ";") preludeStart = index + 1;
    else if (char === "}") {
      blocks.pop();
      preludeStart = index + 1;
    } else if (char === "{") {
      const prelude = css.slice(preludeStart, index).trim();
      const standsAlone = blocks.at(-1) ?? true;
      if (prelude.startsWith("@")) {
        blocks.push(standsAlone && /^@(?:media|supports|layer|container)\b/.test(prelude));
      } else {
        if (standsAlone && prelude.includes(":")) {
          const next = splitList(prelude).flatMap(plainSelector).join(",");
          if (next !== splitList(prelude).join(",")) {
            output += css.slice(copied, preludeStart) + next;
            copied = index;
          }
        }
        blocks.push(false);
      }
      preludeStart = index + 1;
    }
  }
  return output + css.slice(copied);
}

export function plainSelectorsPlugin(): Plugin {
  return {
    name: "t3code:plain-selectors",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type !== "asset" || !file.fileName.endsWith(".css")) continue;
        const css =
          typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source);
        file.source = plainSelectors(css);
      }
    },
  };
}
