const SHELL_SPECIAL_PARAMETER_STARTS = new Set(["?", "!", "#", "@", "*"]);
// `${NAME:-fallback}`, `${NAME#prefix}`, `${NAME[0]}`…, or `${NAME}` with more text after it.
// `${x}$` alone stays a formula, and so does `${n \choose k}$` (no name right after the brace).
const SHELL_PARAMETER_EXPANSION = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?:[:#%/^,[@*!-]|\}.+\$$)/s;
// `$HOME/bin`, `$PATH:…`, `"$NAME"`: a name that starts with two capitals and has three or
// more characters, then a path or quote mark. `$A_B/2$` stays a formula.
const SHELL_VARIABLE_IN_PATH = /^\$[A-Z]{2}[A-Z0-9_]+[/:"']/;

/**
 * True for a `$…$` span that is shell text and not a formula, so it is shown as written.
 * `source` is the whole span with both dollar signs; `followingChar` is what comes after it.
 */
export function isNonFormulaShellDollarSpan(
  source: string,
  followingChar: string | undefined,
): boolean {
  if (!source.startsWith("$") || source.startsWith("$$")) return false;
  return (
    SHELL_SPECIAL_PARAMETER_STARTS.has(source[1] ?? "") ||
    followingChar === "(" ||
    followingChar === "{" ||
    // A formula never holds a straight double quote; a command between two variables does.
    source.includes('"') ||
    SHELL_PARAMETER_EXPANSION.test(source) ||
    SHELL_VARIABLE_IN_PATH.test(source)
  );
}
