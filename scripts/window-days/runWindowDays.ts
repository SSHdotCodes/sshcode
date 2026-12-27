// @effect-diagnostics globalConsole:off nodeBuiltinImport:off preferSchemaOverJson:off - Standalone test runner.
/**
 * Build apps/web, then run `node scripts/window-days/runWindowDays.ts SEED [COUNT]`.
 * A .json day from an earlier failure works in place of SEED. WINDOW_LOG=1 shows
 * each step. WINDOW_SHRINK=0 skips reducing failures. WINDOW_BUILD selects a dist.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { makeDay, playDay, type Day } from "./day.ts";

async function failure(day: Day) {
  try {
    await playDay(day);
    return null;
  } catch (error) {
    return (error instanceof Error ? error.message : String(error)).replace(/#token=[^\s"']+/g, "");
  }
}

// Reuse a shorter day only when it fails the same check in the same action.
async function shrink(day: Day, problem: string) {
  const deadline = performance.now() + 60000;
  const signature = problem.split("\n").slice(0, 2).join("\n");
  const step = day.steps.find((s) => problem.split("\n")[0]?.endsWith(JSON.stringify(s)));
  if (step && day.steps.length > 1) {
    const alone = { ...day, steps: [step] };
    if ((await failure(alone))?.startsWith(signature)) return alone;
  }
  for (let i = 0; i < day.steps.length && day.steps.length > 1 && performance.now() < deadline;) {
    const shorter = { ...day, steps: day.steps.filter((_, index) => index !== i) };
    if ((await failure(shorter))?.startsWith(signature)) day = shorter;
    else i++;
  }
  return day;
}

const [first = "1", count = "1"] = process.argv.slice(2);
const replay = first.endsWith(".json");
if (
  !replay &&
  (!Number.isSafeInteger(Number(first)) ||
    !Number.isSafeInteger(Number(count)) ||
    Number(count) < 1)
)
  throw new Error("Expected SEED [COUNT] or a day.json");
for (let i = 0; i < (replay ? 1 : Number(count)); i++) {
  const seed = Number(first) + i;
  const day: Day = replay ? JSON.parse(NodeFS.readFileSync(first, "utf8")) : makeDay(seed);
  const name = replay ? first : "seed " + seed;
  const start = performance.now();
  const problem = await failure(day);
  console.log(name + " (" + Math.round(performance.now() - start) + " ms) " + (problem ?? "fine"));
  if (!problem) continue;
  process.exitCode = 1;
  if (replay) continue;
  const short = process.env.WINDOW_SHRINK === "0" ? day : await shrink(day, problem);
  const file = NodePath.join(NodeOS.tmpdir(), `window-day-${seed}-${process.pid}.json`);
  NodeFS.writeFileSync(file, JSON.stringify(short, null, 2), { flag: "wx" });
  console.log("Replay " + file + " " + JSON.stringify(short));
}
