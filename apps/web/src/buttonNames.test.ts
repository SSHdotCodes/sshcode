// @effect-diagnostics nodeBuiltinImport:off - reads real source files from disk.
/**
 * Every button needs a name a screen reader can say: visible text, an `aria-label`, or one passed
 * to the primitive that renders it. An icon-only button with neither is silent. This audit reads
 * the source and fails on native `<button>` elements whose only content is icons, so a new one
 * cannot slip in unnamed.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

interface ButtonBlock {
  readonly opening: string;
  readonly body: string;
  readonly line: number;
}

function buttonBlocks(text: string): ButtonBlock[] {
  const out: ButtonBlock[] = [];
  const openRe = /<button\b/g;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(text))) {
    const start = match.index;
    let depth = 0;
    let j = start;
    while (j < text.length) {
      const c = text[j];
      if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      else if (c === ">" && depth === 0) break;
      j += 1;
    }
    const opening = text.slice(start, j + 1);
    let nested = 1;
    let end = -1;
    const closer = /<button\b|<\/button>/g;
    closer.lastIndex = j + 1;
    let cm: RegExpExecArray | null;
    while ((cm = closer.exec(text))) {
      nested += cm[0] === "<button" ? 1 : -1;
      if (nested === 0) {
        end = cm.index;
        break;
      }
    }
    out.push({
      opening,
      body: end >= 0 ? text.slice(j + 1, end) : "",
      line: text.slice(0, start).split("\n").length,
    });
  }
  return out;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of NodeFS.readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const path = NodePath.join(dir, entry);
    if (NodeFS.statSync(path).isDirectory()) out.push(...walk(path));
    else if (entry.endsWith(".tsx") && !entry.includes(".test.")) out.push(path);
  }
  return out;
}

function iconOnlyWithoutName(path: string): string[] {
  const text = NodeFS.readFileSync(path, "utf8");
  const problems: string[] = [];
  for (const block of buttonBlocks(text)) {
    if (!block.body) continue;
    if (/aria-label|aria-labelledby|title=/.test(block.opening)) continue;
    // Take away self-closing icon components, spinners and comments; nothing may remain.
    let rest = block.body;
    rest = rest.replace(/<[A-Z][A-Za-z0-9.]*Icon\b[^>]*\/>/gs, "");
    rest = rest.replace(/<Spinner\b[^>]*\/>/gs, "");
    rest = rest.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    if (rest.trim() !== "") continue;
    problems.push(`${path}:${block.line}`);
  }
  return problems;
}

it("names every icon-only native button", () => {
  const root = NodePath.join(import.meta.dirname);
  const problems = walk(root).flatMap((path) => iconOnlyWithoutName(path));
  expect(problems).toEqual([]);
});
