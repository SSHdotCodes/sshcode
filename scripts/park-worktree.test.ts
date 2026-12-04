// @effect-diagnostics nodeBuiltinImport:off - Isolated Git CLI fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it } from "vite-plus/test";

const makeTempDir = useTempDirs();

it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "parks clean checkouts and preserves untracked files hidden by Git config",
  () => {
    const repo = makeTempDir("park-repo-");
    const checkout = NodePath.join(makeTempDir("park-root-"), "worktree");
    const git = (...args: string[]) => NodeChildProcess.execFileSync("git", ["-C", repo, ...args]);
    git("init", "--quiet");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    git("worktree", "add", "-b", "topic", checkout);
    git("config", "status.showUntrackedFiles", "no");
    const park = () =>
      NodeChildProcess.spawnSync(NodePath.join(import.meta.dirname, "park-worktree.sh"), [
        repo,
        checkout,
      ]);
    const notes = NodePath.join(checkout, "notes.txt");
    NodeFS.writeFileSync(notes, "unfinished");
    expect(park().status).not.toBe(0);
    expect(NodeFS.readFileSync(notes, "utf8")).toBe("unfinished");
    NodeFS.unlinkSync(notes);
    expect(park().status).toBe(0);
    expect(NodeFS.existsSync(checkout)).toBe(false);
  },
);
