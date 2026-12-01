// @effect-diagnostics nodeBuiltinImport:off - Runs from the package prepare lifecycle.
// @effect-diagnostics globalRandom:off - Jitter keeps concurrent hook retries out of lockstep.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const worktree = NodePath.dirname(import.meta.dirname);
const configLockExists = /could not lock config file [^\r\n]*\bFile exists\b/i;
const retryDelaysMs = [40, 80, 160, 320, 640];

export async function configureWorktreeHooks() {
  for (const backoff of [...retryDelaysMs, undefined]) {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(worktree, "node_modules", "vite-plus", "bin", "vp"), "config", "--no-agent"],
      {
        cwd: worktree,
        env: { ...process.env, LC_ALL: "C" },
        stdio: ["inherit", "pipe", "pipe"],
        encoding: "utf8",
      },
    );
    const { status, error, stdout, stderr } = result;
    if (
      backoff !== undefined &&
      status !== null &&
      status !== 0 &&
      !error &&
      configLockExists.test(`${stderr}\n${stdout}`)
    ) {
      await NodeTimersPromises.setTimeout(backoff + Math.floor(Math.random() * 40));
      continue;
    }
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    if (error) process.stderr.write(`${error.message}\n`);
    return status ?? 1;
  }
  return 1;
}

if (import.meta.main) {
  process.exitCode = await configureWorktreeHooks();
}
