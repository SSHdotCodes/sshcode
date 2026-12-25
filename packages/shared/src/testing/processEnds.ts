// @effect-diagnostics nodeBuiltinImport:off - tests ask the real system about a real process.
import * as NodeFS from "node:fs";
import * as NodeTimersPromises from "node:timers/promises";

const hasEnded = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  try {
    // Linux: dead, but the system has not collected it yet.
    return /\) [ZX] /.test(NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

/**
 * Whether the process ends within ten seconds. For a program that was just killed: a kill returns
 * before the program is gone, and an orphan stays listed until the system collects it, so looking
 * once, right away, fails on a busy computer. Pass only a pid the test started itself, of a program
 * that would run much longer than ten seconds on its own.
 */
export async function processEnds(pid: number): Promise<boolean> {
  for (let look = 0; look < 1_000; look += 1) {
    if (hasEnded(pid)) return true;
    await NodeTimersPromises.setTimeout(10);
  }
  return false;
}
