// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import type * as Path from "effect/Path";

import { describe, expect, it } from "vite-plus/test";

import {
  isFilesystemRoot,
  managedWorktreesDirectories,
  resolveWorktreesDirectory,
  warmWorktreeRecordName,
} from "./worktreesDirectory.ts";

// NodePath satisfies the Path.Path interface at runtime for the methods used here.
const path = NodePath as unknown as Path.Path;

describe("warmWorktreeRecordName", () => {
  it("generates a record name from a worktree name", () => {
    expect(warmWorktreeRecordName("my-worktree")).toBe("my-worktree.pool.json");
  });

  it("handles names with special characters", () => {
    expect(warmWorktreeRecordName("work-tree_123")).toBe("work-tree_123.pool.json");
    expect(warmWorktreeRecordName("work.tree")).toBe("work.tree.pool.json");
  });

  it("handles empty name", () => {
    expect(warmWorktreeRecordName("")).toBe(".pool.json");
  });

  it("handles unicode names", () => {
    expect(warmWorktreeRecordName("ワークツリー")).toBe("ワークツリー.pool.json");
  });
});

describe("isFilesystemRoot", () => {
  it("returns true for root directory on POSIX", () => {
    expect(isFilesystemRoot("/", path)).toBe(true);
  });

  it("returns false for non-root directories", () => {
    expect(isFilesystemRoot("/home", path)).toBe(false);
    expect(isFilesystemRoot("/home/user", path)).toBe(false);
    expect(isFilesystemRoot("/tmp", path)).toBe(false);
  });
});

describe("resolveWorktreesDirectory", () => {
  const home = "/home/user";
  const defaultDir = "/home/user/.t3/worktrees";

  it("returns defaultDir when setting is empty", () => {
    expect(resolveWorktreesDirectory("", defaultDir, path, home)).toBe(defaultDir);
  });

  it("expands ~ to home directory", () => {
    const result = resolveWorktreesDirectory("~/worktrees", defaultDir, path, home);
    expect(result).toBe("/home/user/worktrees");
  });

  it("returns absolute paths as-is", () => {
    const result = resolveWorktreesDirectory("/var/worktrees", defaultDir, path, home);
    expect(result).toBe("/var/worktrees");
  });

  it("returns null for relative paths", () => {
    expect(resolveWorktreesDirectory("relative/path", defaultDir, path, home)).toBeNull();
    expect(resolveWorktreesDirectory("./worktrees", defaultDir, path, home)).toBeNull();
  });

  it("returns null for filesystem root", () => {
    expect(resolveWorktreesDirectory("/", defaultDir, path, home)).toBeNull();
  });

  it("resolves dot segments", () => {
    const result = resolveWorktreesDirectory("/var/../home/user/worktrees", defaultDir, path, home);
    expect(result).toBe("/home/user/worktrees");
  });

  it("handles unicode in paths", () => {
    const result = resolveWorktreesDirectory("/home/user/ワークツリー", defaultDir, path, home);
    expect(result).toBe("/home/user/ワークツリー");
  });
});

describe("managedWorktreesDirectories", () => {
  const home = "/home/user";
  const defaultDir = "/home/user/.t3/worktrees";

  it("returns defaultDir when no settings", () => {
    const result = managedWorktreesDirectories(
      { worktreesDirectory: "", previousWorktreesDirectories: [] },
      defaultDir,
      path,
      home,
    );
    expect(result).toEqual([defaultDir]);
  });

  it("includes the configured worktreesDirectory", () => {
    const result = managedWorktreesDirectories(
      { worktreesDirectory: "~/my-worktrees", previousWorktreesDirectories: [] },
      defaultDir,
      path,
      home,
    );
    expect(result).toContain(defaultDir);
    expect(result).toContain("/home/user/my-worktrees");
  });

  it("includes previous worktrees directories", () => {
    const result = managedWorktreesDirectories(
      {
        worktreesDirectory: "",
        previousWorktreesDirectories: ["~/old-worktrees", "/var/old-worktrees"],
      },
      defaultDir,
      path,
      home,
    );
    expect(result).toContain(defaultDir);
    expect(result).toContain("/home/user/old-worktrees");
    expect(result).toContain("/var/old-worktrees");
  });

  it("deduplicates directories", () => {
    const result = managedWorktreesDirectories(
      {
        worktreesDirectory: "~/worktrees",
        previousWorktreesDirectories: ["~/worktrees", "/home/user/worktrees"],
      },
      defaultDir,
      path,
      home,
    );
    const worktreesCount = result.filter((d) => d === "/home/user/worktrees").length;
    expect(worktreesCount).toBe(1);
  });

  it("skips invalid settings (relative paths, root)", () => {
    const result = managedWorktreesDirectories(
      {
        worktreesDirectory: "relative/path",
        previousWorktreesDirectories: ["/", "./also-relative"],
      },
      defaultDir,
      path,
      home,
    );
    expect(result).toEqual([defaultDir]);
  });
});
