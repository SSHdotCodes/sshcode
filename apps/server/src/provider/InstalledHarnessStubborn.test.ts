// @effect-diagnostics nodeBuiltinImport:off - a fake launcher in a temp folder, started for real.
import { expect, it, vi } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { installedVersion } from "./InstalledHarness.ts";

// A minute's wait passes in a third of a second, for Node's own limit and for ours alike.
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (file: string, args: string[], options: { timeout: number }, done: () => void) =>
      actual.execFile(file, args, { ...options, timeout: options.timeout / 200 }, done),
  };
});
vi.mock("node:timers/promises", async (original) => {
  const actual = await original<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: (ms: number, value: unknown, options: object) =>
      actual.setTimeout(ms / 200, value, options),
  };
});

const makeTempDir = useTempDirs();

it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "ends a program that hangs at its version and ignores the request to stop",
  async () => {
    const home = NodeFS.realpathSync(makeTempDir("stubborn-harness-"));
    const command = NodePath.join(home, "opencode");
    const pid = NodePath.join(home, "pid");
    NodeFS.writeFileSync(
      command,
      `#!/bin/sh\ntrap '' TERM\necho $$ > '${pid}'\nwhile :; do sleep 0.1; done\n`,
      { mode: 0o755 },
    );
    await expect(
      installedVersion(
        {
          machine: "Mac",
          home,
          root: NodePath.join(home, "updates"),
          tool: "opencode",
          command,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("took too long");
    expect(() => process.kill(Number(NodeFS.readFileSync(pid, "utf8")), 0)).toThrow("ESRCH");
  },
);
