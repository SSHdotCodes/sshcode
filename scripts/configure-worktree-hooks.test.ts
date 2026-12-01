import { expect, it, vi } from "vite-plus/test";

import { configureWorktreeHooks } from "./configure-worktree-hooks.ts";

const { spawn, delay } = vi.hoisted(() => ({
  spawn: vi.fn(),
  delay: vi.fn(() => Promise.resolve()),
}));
vi.mock("node:child_process", () => ({ spawnSync: spawn }));
vi.mock("node:timers/promises", () => ({ setTimeout: delay }));

it.each([
  { reason: "File exists", failUntil: 1, attempts: 2, status: 0 },
  { reason: "File exists", failUntil: 10, attempts: 6, status: 17 },
  { reason: "Permission denied", failUntil: 1, attempts: 1, status: 17 },
])("uses $attempts hook attempts on $reason with exit $status", async (fixture) => {
  spawn.mockClear().mockImplementation(() =>
    spawn.mock.calls.length <= fixture.failUntil
      ? {
          status: 17,
          stderr: `error: could not lock config file .git/config: ${fixture.reason}\n`,
        }
      : { status: 0, stdout: "hooks configured\n" },
  );
  delay.mockClear();
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await configureWorktreeHooks()).toBe(fixture.status);
    expect(spawn).toHaveBeenCalledTimes(fixture.attempts);
    expect(delay).toHaveBeenCalledTimes(fixture.attempts - 1);
    if (fixture.status === 0) {
      expect(stdout).toHaveBeenCalledWith("hooks configured\n");
      expect(stderr).not.toHaveBeenCalled();
    } else {
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(fixture.reason));
    }
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});
