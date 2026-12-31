// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** What the compositor can animate by itself. Anything else is painted by the main thread. */
const COMPOSITOR = new Set(["transform", "translate", "rotate", "scale", "opacity"]);

/** Loops that are drawn by the main thread on purpose, each with its reason. */
const ALLOWED = new Map([
  ["wf-flow", "moves ten times a second, and only on the workflow page"],
  ["effort-shimmer", "runs only while the effort slider is open"],
  ["effort-breathe", "runs only while the effort slider is open"],
]);

const source = import.meta.dirname;
const css = NodeFS.readdirSync(source, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".css"))
  .map((file) =>
    NodeFS.readFileSync(NodePath.join(source, file), "utf8").replaceAll(/\/\*[\s\S]*?\*\//g, ""),
  )
  .join("\n");

/** Each `@keyframes` with the properties it changes. */
function keyframes() {
  const found = new Map<string, ReadonlySet<string>>();
  for (const { 0: head, 1: name, index } of css.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
    let end = index + head.length;
    for (let depth = 1; depth > 0; end++) {
      if (css[end] === "{") depth++;
      else if (css[end] === "}") depth--;
    }
    const body = css.slice(index + head.length, end);
    const properties = Array.from(body.matchAll(/([\w-]+)\s*:/g), (match) => match[1]!);
    found.set(
      name!,
      new Set(properties.filter((property) => property !== "animation-timing-function")),
    );
  }
  return found;
}

describe("animations that never end", () => {
  it("moves the Board paint by exactly one picture every 30th of a second", () => {
    const line = css.split("@utility session-box-paintline {")[1]!.split("@utility")[0]!;
    const [, seconds, frames] = /session-box-wet-paint ([\d.]+)s steps\((\d+)\)/.exec(line)!;
    expect(Number(frames)).toBe(78);
    expect(Number(frames) / Number(seconds)).toBe(30);
    expect(line).toContain(`height: ${Number(frames) * 100}%`);
    // A stationary mask around an animation adds a render pass per visible card.
    expect(line.split("&::before")[0]).not.toMatch(/mask[-:]/);
  });

  it("run on the compositor", () => {
    const endless = Array.from(css.matchAll(/animat[\w-]*\s*:\s*([^;}]*\binfinite\b[^;}]*)/g))
      .flatMap((match) => match[1]!.split(/[\s,()]+/))
      .filter((word) => word !== "infinite");
    const painted = Array.from(keyframes())
      .filter(([name]) => endless.includes(name) && !ALLOWED.has(name))
      .map(([name, properties]) => [name, [...properties].filter((p) => !COMPOSITOR.has(p))])
      .filter(([, properties]) => properties!.length > 0);
    // One such loop redraws the window at the display's full rate for as long as it is in view.
    expect(painted).toEqual([]);
    expect(endless).toContain("session-box-wet-paint");
  });

  it("are not watched turn by turn", () => {
    const watchers = NodeFS.readdirSync(source, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.|unheardAnimationLoops/.test(file))
      .filter((file) =>
        /onAnimationIteration|animationiteration/.test(
          NodeFS.readFileSync(NodePath.join(source, file), "utf8"),
        ),
      );
    // The event never comes (see lib/unheardAnimationLoops.ts). Use a timer.
    expect(watchers).toEqual([]);
  });
});
