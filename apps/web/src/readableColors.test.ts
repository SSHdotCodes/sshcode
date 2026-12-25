// @effect-diagnostics nodeBuiltinImport:off - Reads the app's real stylesheet.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { converter, parse, wcagContrast, type Rgb } from "culori";
import { describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const toRgb = converter("rgb");
type Tokens = ReadonlyMap<string, string>;

/** The text between the braces of the rule that starts with `opening`. */
function ruleBody(css: string, opening: string): string {
  const start = css.indexOf(opening);
  if (start === -1) throw new Error(`No rule starts with ${opening}`);
  const from = css.indexOf("{", start) + 1;
  let depth = 1;
  let at = from;
  for (; depth > 0; at += 1) depth += css[at] === "{" ? 1 : css[at] === "}" ? -1 : 0;
  return css.slice(from, at - 1);
}

function declarations(css: string): Map<string, string> {
  return new Map(
    [...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]),
  );
}

/** Splits `a, b(c, d), e` at its outer commas. */
function splitArguments(value: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const character of value) {
    if (character === "," && depth === 0) {
      parts.push("");
      continue;
    }
    depth += character === "(" ? 1 : character === ")" ? -1 : 0;
    parts[parts.length - 1] += character;
  }
  return parts.map((part) => part.trim());
}

function resolve(value: string, tokens: Tokens): Rgb {
  const variable = /^var\((--[\w-]+)\)$/.exec(value);
  if (variable) {
    const next = tokens.get(variable[1]!);
    if (next === undefined) throw new Error(`${variable[1]} is not set`);
    return resolve(next, tokens);
  }
  const faded = /^--alpha\((.+) \/ ([\d.]+)%\)$/.exec(value);
  if (faded) return { ...resolve(faded[1]!, tokens), alpha: Number(faded[2]) / 100 };
  const mix = /^color-mix\(in srgb,(.+)\)$/s.exec(value);
  if (mix) {
    const [first, second] = splitArguments(mix[1]!);
    const share = /^(.+?) ([\d.]+)%$/s.exec(first!)!;
    const a = resolve(share[1]!, tokens);
    const amount = Number(share[2]) / 100;
    if (second === "transparent") return { ...a, alpha: (a.alpha ?? 1) * amount };
    const b = resolve(second!, tokens);
    const channel = (name: "r" | "g" | "b") => a[name] * amount + b[name] * (1 - amount);
    return { mode: "rgb", r: channel("r"), g: channel("g"), b: channel("b") };
  }
  const color = toRgb(parse(value));
  if (!color) throw new Error(`Cannot read the color ${value}`);
  return color;
}

/** What the eye gets when a see-through color lies on another one. */
function over(top: Rgb, below: Rgb): Rgb {
  const alpha = top.alpha ?? 1;
  const channel = (name: "r" | "g" | "b") => top[name] * alpha + below[name] * (1 - alpha);
  return { mode: "rgb", r: channel("r"), g: channel("g"), b: channel("b") };
}

const styles = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "index.css"), "utf8");
const tailwind = NodeFS.readFileSync(require.resolve("tailwindcss/theme.css"), "utf8");
const root = ruleBody(styles, ":root {\n  color-scheme: light;");
const sidebar = ruleBody(styles, "\n[data-app-sidebar] {");
const diffCounts = {
  "red-green": ruleBody(styles, ":root {\n  --diff-addition:"),
  "blue-orange": ruleBody(styles, ':root[data-diff-color-scheme="blue-orange"] {'),
};
const shared = [
  ...declarations(tailwind),
  ...[...declarations(styles)].filter(([name]) => name.startsWith("--color-zinc-")),
];

function tokensFor(appearance: "light" | "dark", inSidebar: boolean): Tokens {
  const dark = (rule: string) => ruleBody(rule, "@variant dark {");
  const light = (rule: string) => rule.replace(dark(rule), "");
  const rules = inSidebar ? [root, sidebar] : [root];
  return new Map([
    ...shared,
    ["--contrast-foreground", "var(--foreground)"],
    ...rules.flatMap((rule) => [
      ...declarations(light(rule)),
      ...(appearance === "dark" ? declarations(dark(rule)) : []),
    ]),
  ]);
}

// Every word is at least 4.5 times as bright or dark as what it stands on (WCAG AA). A surface
// that is see-through is laid on each solid one a hovered or highlighted row can stand on.
describe.each(["light", "dark"] as const)("%s look", (appearance) => {
  it.each(["red-green", "blue-orange"] as const)("change counts can be read in %s", (scheme) => {
    const tokens = new Map(tokensFor(appearance, false));
    for (const [name, value] of declarations(diffCounts[scheme])) {
      const either = /^light-dark\((.+)\)$/.exec(value);
      const picked = either && splitArguments(either[1]!)[appearance === "light" ? 0 : 1];
      tokens.set(name, picked ?? value);
    }
    for (const kind of ["addition", "deletion"]) {
      const word = declarations(styles).get(`--text-color-diff-${kind}`)!;
      for (const surface of ["--background", "--card", "--popover"]) {
        const below = resolve(`var(${surface})`, tokens);
        const ratio = wcagContrast(resolve(word, tokens), below);
        expect(ratio, `${kind} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it.each([
    ["the app", false, ["--background", "--card", "--popover"], ["--accent", "--muted"]],
    [
      "the sidebar",
      true,
      ["--sidebar"],
      ["--sidebar-row-hover", "--sidebar-row-active", "--sidebar-row-selected"],
    ],
  ] as const)("words can be read on every surface of %s", (_, inSidebar, solid, rows) => {
    const tokens = tokensFor(appearance, inSidebar);
    const color = (name: string) => resolve(`var(${name})`, tokens);
    const words = [
      "--foreground",
      "--muted-foreground",
      "--sidebar-muted-foreground",
      "--destructive-foreground",
      "--success-foreground",
      "--warning-foreground",
      "--info-foreground",
      "--attention-foreground",
      "--update-foreground",
    ];
    const surfaces = solid.flatMap((name) => [
      [name, color(name)] as const,
      ...rows.map((row) => [`${row} on ${name}`, over(color(row), color(name))] as const),
    ]);
    const hardToRead = (surface: string, below: Rgb, on: ReadonlyArray<string>) =>
      on.flatMap((word) => {
        const ratio = wcagContrast(over(color(word), below), below);
        return ratio < 4.5 ? [`${word} on ${surface}: ${ratio.toFixed(2)}`] : [];
      });
    expect(surfaces.flatMap(([surface, below]) => hardToRead(surface, below, words))).toEqual([]);
    // A message bubble holds its own words, quiet ones and errors.
    const bubble = over(color("--message-surface"), color("--background"));
    const inBubble = ["--message-foreground", "--muted-foreground", "--destructive-foreground"];
    expect(hardToRead("--message-surface", bubble, inBubble)).toEqual([]);
  });
});
