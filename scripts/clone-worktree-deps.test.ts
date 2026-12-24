// @effect-diagnostics nodeBuiltinImport:off - Exercises the APFS helper with temporary Git checkouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it } from "vite-plus/test";
import { cloneWorktreeDeps } from "./clone-worktree-deps.ts";

const makeTempDir = useTempDirs();
const canClone =
  HostProcess.Platform.defaultValue() === "darwin" &&
  NodeChildProcess.spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore" }).status === 0;

function fixture() {
  const root = NodeFS.realpathSync(makeTempDir("t3-clone-worktree-deps-"));
  const source = NodePath.join(root, "source");
  NodeFS.mkdirSync(source);
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: source,
      stdio: "ignore",
    });
  const write = (directory: string, file: string, contents: string) => {
    const path = NodePath.join(directory, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, contents);
  };
  const lock = "lockfileVersion: '9.0'\n";
  git("init", "-q");
  write(source, ".gitignore", "node_modules/\noutput/\n.npmrc\n");
  write(source, "pnpm-lock.yaml", lock);
  write(source, "package.json", "{}");
  write(
    source,
    "t3.json",
    JSON.stringify({
      worktreeSetupCache: { inputs: ["**/package.json", "**/pnpm-lock.yaml", "**/.npmrc"] },
    }),
  );
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "setup");
  const worktree = NodePath.join(root, "worktree");
  git("worktree", "add", "--quiet", "--detach", worktree);
  write(
    source,
    "node_modules/.modules.yaml",
    JSON.stringify({
      nodeLinker: "isolated",
      virtualStoreDir: ".pnpm",
      pendingBuilds: [],
      included: { dependencies: true, devDependencies: true, optionalDependencies: true },
    }),
  );
  write(
    source,
    "node_modules/.pnpm-workspace-state-v1.json",
    JSON.stringify({
      filteredInstall: false,
      projects: { [source]: { name: "fixture" } },
    }),
  );
  write(source, "node_modules/.pnpm/lock.yaml", lock);
  write(source, "node_modules/.pnpm/dependency.txt", "source");
  write(source, "node_modules/.bin/tool", "old launcher");
  write(source, "output/log.txt", "unrelated generated output");
  return { root, source, worktree, git, write };
}

it.skipIf(!canClone)(
  "clones independent package files but discards checkout-specific launchers",
  () => {
    const { source, worktree, write } = fixture();
    const discard = cloneWorktreeDeps(source, worktree);
    expect(discard).toBeTypeOf("function");
    const dependency = "node_modules/.pnpm/dependency.txt";
    expect(NodeFS.readFileSync(NodePath.join(worktree, dependency), "utf8")).toBe("source");
    expect(NodeFS.existsSync(NodePath.join(worktree, "node_modules/.bin"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(worktree, "output"))).toBe(false);
    write(worktree, dependency, "destination");
    expect(NodeFS.readFileSync(NodePath.join(source, dependency), "utf8")).toBe("source");
    discard!();
    expect(NodeFS.existsSync(NodePath.join(worktree, "node_modules"))).toBe(false);
  },
);

it.skipIf(!canClone)("seeds dependencies from a checkout several source commits behind", () => {
  const { root, source, git, write } = fixture();
  const commit = (message: string) =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qm",
      message,
    );
  write(source, "rename.txt", "rename me");
  write(source, "delete.txt", "delete me");
  git("add", "rename.txt", "delete.txt");
  commit("add files");
  git("mv", "rename.txt", "renamed.txt");
  commit("rename file");
  git("rm", "delete.txt");
  commit("delete file");
  const destination = NodePath.join(root, "new-worktree");
  git("worktree", "add", "--quiet", "--detach", destination);
  // Use the original, older checkout as the installed source.
  git("checkout", "--quiet", "--detach", "HEAD~3");
  expect(cloneWorktreeDeps(source, destination)).toBeTypeOf("function");
  expect(NodeFS.readFileSync(NodePath.join(destination, "renamed.txt"), "utf8")).toBe("rename me");
  expect(NodeFS.existsSync(NodePath.join(destination, "rename.txt"))).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(destination, "delete.txt"))).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(destination, "output"))).toBe(false);
});

it.skipIf(!canClone)("keeps simultaneous clones from the same source independent", async () => {
  const { root, source, worktree, git, write } = fixture();
  const other = NodePath.join(root, "other");
  git("worktree", "add", "--quiet", "--detach", other);
  const exec = NodeUtil.promisify(NodeChildProcess.execFile);
  const module = new URL("./clone-worktree-deps.ts", import.meta.url).href;
  await Promise.all(
    [worktree, other].map((destination) =>
      exec(HostProcess.ExecutablePath.defaultValue(), [
        "--input-type=module",
        "-e",
        "const { cloneWorktreeDeps } = await import(process.argv[1]); if (!cloneWorktreeDeps(process.argv[2], process.argv[3])) process.exitCode = 1;",
        module,
        source,
        destination,
      ]),
    ),
  );
  const dependency = "node_modules/.pnpm/dependency.txt";
  write(worktree, dependency, "destination");
  expect(NodeFS.readFileSync(NodePath.join(source, dependency), "utf8")).toBe("source");
  expect(NodeFS.readFileSync(NodePath.join(other, dependency), "utf8")).toBe("source");
});

it.skipIf(!canClone)("clones past ignored packages that no install reads", () => {
  const setup = fixture();
  setup.write(setup.source, "output/tools/device-hub/package.json", '{"name":"device-hub"}');
  expect(cloneWorktreeDeps(setup.source, setup.worktree)).toBeTypeOf("function");
  expect(
    NodeFS.existsSync(NodePath.join(setup.worktree, "node_modules/.pnpm/dependency.txt")),
  ).toBe(true);
  expect(NodeFS.existsSync(NodePath.join(setup.worktree, "output"))).toBe(false);
});

it.skipIf(!canClone)("leaves the install cold for an ignored package of the workspace", () => {
  const setup = fixture();
  setup.write(setup.source, "output/package.json", '{"name":"generated"}');
  setup.write(
    setup.source,
    "node_modules/.pnpm-workspace-state-v1.json",
    JSON.stringify({
      filteredInstall: false,
      projects: {
        [setup.source]: { name: "fixture" },
        [NodePath.join(setup.source, "output")]: { name: "generated" },
      },
    }),
  );
  // Present in both, so only the check for ignored packages can refuse it.
  setup.write(setup.worktree, "output/log.txt", "generated");
  expect(cloneWorktreeDeps(setup.source, setup.worktree)).toBeUndefined();
  expect(NodeFS.existsSync(NodePath.join(setup.worktree, "node_modules"))).toBe(false);
});

it.skipIf(!canClone)("leaves the install cold for an ignored folder the lockfile installs", () => {
  const setup = fixture();
  const lock = "lockfileVersion: '9.0'\npackages:\n  local@file:output/local: {}\n";
  setup.write(setup.source, "pnpm-lock.yaml", lock);
  setup.git("-c", "user.name=F", "-c", "user.email=f@example.test", "commit", "-qam", "local");
  const destination = NodePath.join(setup.root, "local");
  setup.git("worktree", "add", "--quiet", "--detach", destination);
  setup.write(setup.source, "node_modules/.pnpm/lock.yaml", lock);
  expect(cloneWorktreeDeps(setup.source, destination)).toBeTypeOf("function");
  const other = NodePath.join(setup.root, "other");
  setup.git("worktree", "add", "--quiet", "--detach", other);
  setup.write(setup.source, "output/local/package.json", '{"name":"local"}');
  expect(cloneWorktreeDeps(setup.source, other)).toBeUndefined();
});

it.skipIf(!canClone)("leaves the install cold for a local package-manager override", () => {
  const setup = fixture();
  setup.write(setup.source, ".npmrc", "node-linker=hoisted");
  expect(cloneWorktreeDeps(setup.source, setup.worktree)).toBeUndefined();
});

it.skipIf(!canClone).each(["source", "worktree"] as const)(
  "leaves the install cold when %s has uncommitted dependency inputs",
  (directory) => {
    const setup = fixture();
    setup.write(setup[directory], "package.json", '{"name":"edited"}');
    expect(cloneWorktreeDeps(setup.source, setup.worktree)).toBeUndefined();
    expect(NodeFS.existsSync(NodePath.join(setup.worktree, "node_modules"))).toBe(false);
  },
);
