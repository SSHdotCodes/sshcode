// @effect-diagnostics nodeBuiltinImport:off - Runs from the package prepare lifecycle.
// @effect-diagnostics globalRandom:off - Jitter keeps concurrent hook retries out of lockstep.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const worktree = NodePath.dirname(import.meta.dirname);
const hooksDir = ".vite-hooks";
const preparedHooks = NodePath.join(worktree, "node_modules", ".t3-worktree-hooks");
const configLockExists = /could not lock config file [^\r\n]*\bFile exists\b/i;
const retryDelaysMs = [40, 80, 160, 320, 640];

export async function configureWorktreeHooks(cwd = worktree, env = process.env) {
  for (const backoff of [...retryDelaysMs, undefined]) {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(worktree, "node_modules", "vite-plus", "bin", "vp"), "config", "--no-agent"],
      {
        cwd,
        env: { ...env, LC_ALL: "C" },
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

/** Generate dispatchers without changing the linked checkout or its shared Git config. */
export async function prepareWorktreeHooks() {
  const scratch = NodeFS.mkdtempSync(NodePath.join(worktree, "node_modules", ".t3-hooks-"));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NodeOS.devNull,
  };
  try {
    if (
      NodeChildProcess.spawnSync("git", ["init", "--quiet", "--template="], {
        cwd: scratch,
        env,
        stdio: "ignore",
      }).status !== 0
    )
      return;
    NodeFS.mkdirSync(NodePath.join(scratch, hooksDir));
    NodeFS.writeFileSync(NodePath.join(scratch, "package.json"), '{"private":true}');
    if (await configureWorktreeHooks(scratch, env)) return;
    const generated = NodePath.join(scratch, hooksDir, "_");
    if (!NodeFS.existsSync(NodePath.join(generated, "h"))) return;
    NodeFS.rmSync(preparedHooks, { recursive: true, force: true });
    NodeFS.renameSync(generated, preparedHooks);
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Use the prepared dispatchers when Git already points at the standard hook directory. */
export async function reuseWorktreeHooks() {
  if (["HUSKY", "VP_GIT_HOOKS", "VITE_GIT_HOOKS"].some((key) => process.env[key] === "0")) return 0;
  const hooks = NodePath.join(worktree, hooksDir);
  const target = NodePath.join(hooks, "_");
  try {
    if (
      NodeFS.lstatSync(hooks, { throwIfNoEntry: false })?.isDirectory() &&
      !NodeFS.lstatSync(target, { throwIfNoEntry: false }) &&
      NodeFS.lstatSync(preparedHooks, { throwIfNoEntry: false })?.isDirectory() &&
      NodeFS.lstatSync(NodePath.join(preparedHooks, "h"), { throwIfNoEntry: false })?.isFile()
    ) {
      const config = NodeChildProcess.spawnSync(
        "git",
        ["config", "-z", "--get-regexp", "^(core\\.hookspath|vp\\.hooks\\.)"],
        { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      if (config.status === 0) {
        const entries = new Map(
          config.stdout
            .split("\0")
            .filter(Boolean)
            .map((line) => {
              const split = line.indexOf("\n");
              return split === -1
                ? ([line, ""] as const)
                : ([line.slice(0, split), line.slice(split + 1)] as const);
            }),
        );
        if (
          entries.get("core.hookspath") === `${hooksDir}/_` &&
          entries.get("vp.hooks.dir") === hooksDir &&
          entries.get("vp.hooks.prefix") === "." &&
          !entries.has("vp.hooks.disabled")
        ) {
          NodeFS.renameSync(preparedHooks, target);
          return 0;
        }
      }
    }
  } catch {
    // The normal Vite+ command still handles custom config and unavailable caches.
  }
  return configureWorktreeHooks();
}

if (import.meta.main) {
  const started = performance.now();
  process.exitCode = await configureWorktreeHooks();
  if (process.env.T3CODE_WORKTREE_TIMINGS === "1") {
    process.stdout.write(`worktree.hooks_ms ${(performance.now() - started).toFixed(2)}\n`);
  }
}
