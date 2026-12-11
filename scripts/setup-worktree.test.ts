// @effect-diagnostics nodeBuiltinImport:off - Isolated worktree setup CLI fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it } from "vite-plus/test";

const makeTempDir = useTempDirs();
const linksSupported = HostProcess.Platform.defaultValue() !== "win32";

it.each([
  {
    name: "user-created",
    subagent: "0",
    phase: "",
    cloneOnly: false,
    installs: true,
    warms: true,
    links: true,
  },
  {
    name: "subagent",
    subagent: "1",
    phase: "",
    cloneOnly: false,
    installs: true,
    warms: false,
    links: true,
  },
  {
    name: "warm fill",
    subagent: "1",
    phase: "prepare",
    cloneOnly: false,
    installs: true,
    warms: false,
    links: false,
  },
  {
    name: "warm claim",
    subagent: "1",
    phase: "reuse",
    cloneOnly: false,
    installs: false,
    warms: false,
    links: true,
  },
  {
    name: "warm claim with prepared hooks",
    subagent: "1",
    phase: "reuse",
    cloneOnly: false,
    installs: false,
    warms: false,
    links: true,
  },
  {
    name: "clone-only refill without a seed",
    subagent: "1",
    phase: "prepare",
    cloneOnly: true,
    installs: false,
    warms: false,
    links: false,
  },
] as const)(
  "$name worktrees run the appropriate setup stages",
  ({ name, subagent, phase, cloneOnly, installs, warms, links }) => {
    const root = makeTempDir("sshcode-worktree-setup-");
    const bin = NodePath.join(root, "bin");
    const project = NodePath.join(root, "project");
    const worktree = NodePath.join(root, "worktree");
    const scripts = NodePath.join(worktree, "scripts");
    const webScripts = NodePath.join(worktree, "apps", "web", "scripts");
    const vpBin = NodePath.join(worktree, "node_modules", "vite-plus", "bin");
    for (const directory of [bin, project, scripts, webScripts, vpBin]) {
      NodeFS.mkdirSync(directory, { recursive: true });
    }
    NodeFS.copyFileSync(
      NodePath.join(import.meta.dirname, "setup-worktree.ts"),
      NodePath.join(scripts, "setup-worktree.mts"),
    );
    NodeFS.copyFileSync(
      NodePath.join(import.meta.dirname, "clone-worktree-deps.ts"),
      NodePath.join(scripts, "clone-worktree-deps.ts"),
    );
    NodeFS.copyFileSync(
      NodePath.join(import.meta.dirname, "configure-worktree-hooks.ts"),
      NodePath.join(scripts, "configure-worktree-hooks.ts"),
    );
    NodeFS.writeFileSync(
      NodePath.join(bin, "vp"),
      '#!/bin/sh\n[ "$1" = --version ] || touch installed\n',
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(bin, "vp.cmd"),
      '@if not "%1"=="--version" type nul > installed\r\n',
    );
    NodeFS.writeFileSync(
      NodePath.join(webScripts, "warm-dep-cache.ts"),
      'require("node:fs").writeFileSync("warmed", "");\n',
    );
    if (linksSupported) {
      NodeFS.mkdirSync(NodePath.join(project, "infra", "relay"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(project, "infra", "relay", ".env"), "RELAY=1\n");
      NodeFS.writeFileSync(NodePath.join(project, ".env"), "FIXTURE=1\n");
    }
    NodeFS.writeFileSync(
      NodePath.join(vpBin, "vp"),
      `const fs = require("node:fs");
if (process.cwd().includes(".t3-hooks-")) {
  fs.mkdirSync(".vite-hooks/_", {recursive: true});
  fs.writeFileSync(".vite-hooks/_/h", "generated");
} else {
  fs.writeFileSync("configured-hooks", "");
}
`,
    );
    const env = {
      ...process.env,
      PATH: [bin, process.env.PATH].filter(Boolean).join(NodePath.delimiter),
      GIT_CONFIG_GLOBAL: NodeOS.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      T3CODE_PROJECT_ROOT: project,
      T3CODE_SUBAGENT_WORKTREE: subagent,
      T3CODE_WORKTREE_SETUP_CLONE_ONLY: cloneOnly ? "1" : "0",
    };
    const run = (phase: string) =>
      NodeChildProcess.spawnSync(process.execPath, [NodePath.join(scripts, "setup-worktree.mts")], {
        env: { ...env, T3CODE_WORKTREE_SETUP_CACHE: phase },
        encoding: "utf8",
        timeout: 5000,
      });
    const usePreparedHooks = name === "warm claim with prepared hooks";
    if (usePreparedHooks) {
      NodeFS.mkdirSync(NodePath.join(worktree, ".vite-hooks"));
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: worktree, env });
      git("init", "--quiet", "--template=");
      git("config", "core.hooksPath", ".vite-hooks/_");
      git("config", "vp.hooks.dir", ".vite-hooks");
      git("config", "vp.hooks.prefix", ".");
      const prepared = run("prepare");
      expect(prepared.status, prepared.stderr).toBe(0);
      NodeFS.rmSync(NodePath.join(worktree, "installed"));
    }
    const result = run(phase);
    expect(result.status, result.error?.message ?? result.stderr).toBe(cloneOnly ? 1 : 0);
    expect(NodeFS.existsSync(NodePath.join(worktree, "installed"))).toBe(installs);
    expect(NodeFS.existsSync(NodePath.join(worktree, "warmed"))).toBe(warms);
    expect(NodeFS.existsSync(NodePath.join(worktree, ".env"))).toBe(links && linksSupported);
    expect(NodeFS.existsSync(NodePath.join(worktree, "configured-hooks"))).toBe(
      phase === "reuse" && !usePreparedHooks,
    );
    if (usePreparedHooks)
      expect(NodeFS.readFileSync(NodePath.join(worktree, ".vite-hooks", "_", "h"), "utf8")).toBe(
        "generated",
      );
  },
);
