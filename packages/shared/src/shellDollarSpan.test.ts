import { describe, expect, it } from "vite-plus/test";

import { isNonFormulaShellDollarSpan } from "./shellDollarSpan.ts";

describe("isNonFormulaShellDollarSpan", () => {
  it.each([
    ["opening $?", "$?$", undefined],
    ["opening $!", "$!$", undefined],
    ["opening $#", "$#$", undefined],
    ["opening $@", "$@$", undefined],
    ["opening $*", "$*$", undefined],
    ["followed by a command substitution", "$x$", "("],
    ["followed by a parameter expansion", "$x$", "{"],
    [
      "a command between two variables",
      `\${T3CODE_THREAD_ID:-none}"; uname -s; ssh mac 'uname -s'; echo "exit=$`,
      "?",
    ],
    ["a default-value expansion", "${NAME:-none} and $", "x"],
    ["a braced variable with more text", "${HOME}/bin:$", "P"],
    ["a quoted variable", `$HOME" "$`, "U"],
    ["a variable in a path", "$HOME/bin:$", "P"],
    ["a variable list", "$PATH:$", "H"],
  ] as const)("rejects a span with %s", (_label, source, followingChar) => {
    expect(isNonFormulaShellDollarSpan(source, followingChar)).toBe(true);
  });

  it.each([
    ["$x^2$", undefined],
    ["$(a+b)^2$", undefined],
    ["$x$", "?"],
    ["${x}$", undefined],
    ["${n \\choose k}$", undefined],
    ["$ABC = 60^\\circ$", undefined],
    ["$AB$", undefined],
    ["$A_B/2$", undefined],
    ["$$x^2$$", undefined],
    ["\\(x\\)", undefined],
  ] as const)("keeps formula syntax %s followed by %s", (source, followingChar) => {
    expect(isNonFormulaShellDollarSpan(source, followingChar)).toBe(false);
  });

  it("does not classify price text as a formula span", () => {
    expect(isNonFormulaShellDollarSpan("$5 and $10", undefined)).toBe(false);
  });
});
