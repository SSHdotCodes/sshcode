// @effect-diagnostics nodeBuiltinImport:off - Runs before the workspace dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const workspaceState = ".pnpm-workspace-state-v1.json";

function git(cwd: string, args: readonly string[]) {
  return NodeChildProcess.spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function realDirectory(path: string) {
  return NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Seeds a fresh install from an existing checkout on the same APFS volume. */
export function cloneWorktreeDeps(
  projectRoot: string,
  worktreeRoot: string,
  onClone?: (elapsedMs: number) => void,
) {
  // eslint-disable-next-line t3code/no-global-process-runtime -- Workspace packages are not installed during setup.
  if (process.platform !== "darwin") return;
  const copied: string[] = [];
  const discard = () => {
    for (const path of copied.toReversed()) NodeFS.rmSync(path, { force: true, recursive: true });
  };
  try {
    const project = git(projectRoot, ["rev-parse", "--show-toplevel"]);
    if (project.status !== 0) return;
    const source = NodeFS.realpathSync(project.stdout.trimEnd());
    const worktree = NodeFS.realpathSync(worktreeRoot);
    if (source === worktree) return;
    const modules = NodePath.join(source, "node_modules");
    const destination = NodePath.join(worktree, "node_modules");
    if (!realDirectory(modules) || NodeFS.lstatSync(destination, { throwIfNoEntry: false })) return;
    if (NodeFS.statSync(modules).dev !== NodeFS.statSync(worktree).dev) return;

    const commonDir = (cwd: string) =>
      git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const sourceGit = commonDir(source);
    const targetGit = commonDir(worktree);
    if (
      sourceGit.status !== 0 ||
      targetGit.status !== 0 ||
      NodeFS.realpathSync(sourceGit.stdout.trimEnd()) !==
        NodeFS.realpathSync(targetGit.stdout.trimEnd())
    )
      return;

    const config: { worktreeSetupCache?: { inputs?: unknown } } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(worktree, "t3.json"), "utf8"),
    );
    const inputs = config.worktreeSetupCache?.inputs;
    if (
      !Array.isArray(inputs) ||
      inputs.length === 0 ||
      !inputs.every((input) => typeof input === "string")
    )
      return;
    const pathspecs = [
      ":(top,literal)t3.json",
      ":(top,literal).gitmodules",
      ":(top,glob)**/.gitattributes",
      ...inputs.map((input) => `:(top,glob)${input}`),
      ":(top,exclude,glob)**/node_modules/**",
    ];
    const sourceHead = git(source, ["rev-parse", "--verify", "HEAD"]);
    if (
      sourceHead.status !== 0 ||
      git(worktree, [
        "diff",
        "--quiet",
        "--no-ext-diff",
        sourceHead.stdout.trimEnd(),
        "HEAD",
        "--",
        ...pathspecs,
      ]).status !== 0
    )
      return;
    // Folders of ignored package.json files in the source, such as tools the app keeps under .t3.
    const ignoredPackages: string[] = [];
    for (const directory of [source, worktree]) {
      const status = git(directory, [
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        "--",
        ...pathspecs,
      ]);
      const entries = status.stdout?.split("\0").filter(Boolean) ?? [];
      if (status.status !== 0 || entries.some((entry) => !entry.startsWith("!! "))) return;
      if (
        entries.some(
          (entry) => !entry.endsWith("/") || NodePath.basename(entry.slice(3)) !== "node_modules",
        )
      ) {
        // Git reports ignored folders even when none of their files match these pathspecs.
        const ignored = git(directory, [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "-z",
          "--",
          ...pathspecs,
        ]);
        if (ignored.status !== 0) return;
        for (const file of ignored.stdout.split("\0").filter(Boolean)) {
          const folder = NodePath.posix.dirname(file);
          if (
            directory !== source ||
            folder === "." ||
            NodePath.posix.basename(file) !== "package.json"
          )
            return;
          ignoredPackages.push(folder);
        }
      }
    }

    // The existing lock and layout must be from a complete, checkout-local pnpm install.
    const layout: {
      nodeLinker?: unknown;
      virtualStoreDir?: unknown;
      pendingBuilds?: unknown;
      included?: unknown;
    } = JSON.parse(NodeFS.readFileSync(NodePath.join(modules, ".modules.yaml"), "utf8"));
    if (
      layout.nodeLinker !== "isolated" ||
      layout.virtualStoreDir !== ".pnpm" ||
      !Array.isArray(layout.pendingBuilds) ||
      layout.pendingBuilds.length !== 0 ||
      layout.included === null ||
      typeof layout.included !== "object" ||
      !("devDependencies" in layout.included) ||
      layout.included.devDependencies !== true ||
      !("dependencies" in layout.included) ||
      layout.included.dependencies !== true ||
      !("optionalDependencies" in layout.included) ||
      layout.included.optionalDependencies !== true ||
      !realDirectory(NodePath.join(modules, ".pnpm"))
    )
      return;
    const lock = NodeFS.readFileSync(NodePath.join(worktree, "pnpm-lock.yaml"), "utf8");
    if (NodeFS.readFileSync(NodePath.join(modules, ".pnpm", "lock.yaml"), "utf8") !== lock) return;
    const state: { projects?: unknown; filteredInstall?: unknown } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(modules, workspaceState), "utf8"),
    );
    if (
      state.filteredInstall !== false ||
      state.projects === null ||
      typeof state.projects !== "object" ||
      !(source in state.projects)
    )
      return;
    // An install reads an ignored package.json only as a workspace package or a local dependency.
    // Refusing for any other one made every worktree a full install, whose 300,000 new files cost
    // macOS's file event service about 50 seconds of processor time.
    const projects = state.projects;
    if (
      ignoredPackages.some(
        (folder) => NodePath.join(source, folder) in projects || lock.includes(folder),
      )
    )
      return;

    const copies = [];
    for (const projectPath of Object.keys(state.projects)) {
      const relative = NodePath.relative(source, projectPath);
      if (
        relative === ".." ||
        relative.startsWith(`..${NodePath.sep}`) ||
        NodePath.isAbsolute(relative)
      )
        return;
      const sourceDir = NodePath.join(source, relative);
      const targetDir = NodePath.join(worktree, relative);
      if (
        NodeFS.realpathSync(sourceDir) !== sourceDir ||
        NodeFS.realpathSync(targetDir) !== targetDir
      )
        return;
      const from = NodePath.join(sourceDir, "node_modules");
      const to = NodePath.join(targetDir, "node_modules");
      if (NodeFS.lstatSync(to, { throwIfNoEntry: false })) return;
      if (realDirectory(from)) copies.push({ from, to });
    }

    // Avoid invoking the macOS developer-tools installer on hosts without a toolchain.
    if (
      NodeChildProcess.spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore" }).status !== 0
    )
      return;
    const temporary = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-worktree-clone-"));
    try {
      const helper = NodePath.join(temporary, "clone");
      if (
        NodeChildProcess.spawnSync(
          "/usr/bin/clang",
          ["-o", helper, NodePath.join(import.meta.dirname, "clone-worktree-deps.c")],
          { stdio: "ignore" },
        ).status !== 0
      )
        return;
      const started = performance.now();
      const clone = NodeChildProcess.spawnSync(
        helper,
        copies.flatMap(({ from, to }) => [from, to]),
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      const cloneMs = performance.now() - started;
      const count = clone.stdout?.split("\n").filter((line) => line === "cloned").length ?? 0;
      copied.push(...copies.slice(0, count).map(({ to }) => to));
      if (clone.status !== 0 || count !== copies.length) {
        discard();
        return;
      }
      for (const to of copied) {
        // Importer shims embed absolute paths. pnpm rebuilds them in the destination.
        NodeFS.rmSync(NodePath.join(to, ".bin"), { force: true, recursive: true });
      }
      NodeFS.rmSync(NodePath.join(destination, workspaceState), { force: true });
      onClone?.(cloneMs);
      return discard;
    } finally {
      NodeFS.rmSync(temporary, { recursive: true, force: true });
    }
  } catch {
    discard();
  }
}
