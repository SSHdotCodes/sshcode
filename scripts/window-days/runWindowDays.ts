// @effect-diagnostics globalConsole:off nodeBuiltinImport:off preferSchemaOverJson:off - Standalone test runner.
/**
 * Build apps/web, then run `node scripts/window-days/runWindowDays.ts SEED [COUNT]`.
 * Use `--work SEED COUNT` for the board, settings, reviews and other everyday moves.
 * Use `--race SEED COUNT` for jumps, filters, pictures and queue edits across windows.
 * Use `--together SEED COUNT` to work in the same chat from two windows at once.
 * Use `--devices SEED COUNT` for two windows, a phone client and two computers.
 * Use `--undo SEED COUNT` for a stale Undo against current and older computers.
 * Use `--open SEED COUNT` to start each day with sshcode open from a terminal.
 * A .json day from an earlier failure works in place of SEED. WINDOW_LOG=1 shows
 * each step. WINDOW_SHRINK=0 skips reducing failures. WINDOW_BUILD selects a dist.
 * WINDOW_SERVER selects the checkout running the benchmark server.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { makeDay, makeWorkDay, makeRaceDay, makeTogetherDay, playDay, type Day } from "./day.ts";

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

const work = process.argv[2] === "--work";
const terminal = process.argv[2] === "--open";
const race = process.argv[2] === "--race";
const together = process.argv[2] === "--together";
const undo = process.argv[2] === "--undo";
const devices = process.argv[2] === "--devices" || undo;
const [first = "1", count = "1"] = process.argv.slice(
  terminal || together || race || work || devices ? 3 : 2,
);
const replay = first.endsWith(".json");
if (
  !replay &&
  (!Number.isSafeInteger(Number(first)) ||
    !Number.isSafeInteger(Number(count)) ||
    Number(count) < 1)
)
  throw new Error("Expected SEED [COUNT] or a day.json");
if (devices && !replay) {
  const { playDeviceDays } = await import("./devices.ts");
  await playDeviceDays(
    Array.from({ length: Number(count) }, (_, i) => Number(first) + i),
    undo,
  );
}
const standaloneDays = replay ? 1 : devices ? 0 : Number(count);
for (let i = 0; i < standaloneDays; i++) {
  const seed = Number(first) + i;
  const day: Day = replay
    ? JSON.parse(NodeFS.readFileSync(first, "utf8"))
    : work
      ? makeWorkDay(seed)
      : race
        ? makeRaceDay(seed)
        : together
          ? makeTogetherDay(seed)
          : makeDay(seed);
  if (terminal && !replay) day.steps[0]!.action = "sshcode open";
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
