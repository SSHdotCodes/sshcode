// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- review proofs at the process boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";

const tempDir = useTempDirs();
const BIN = NodePath.resolve(import.meta.dirname, "../bin.ts");

const firstText = (stream: NodeJS.ReadableStream, text: string) =>
  new Promise<string>((resolve) => {
    let seen = "";
    stream.on("data", (bytes: Buffer) => {
      seen += bytes.toString("utf8");
      if (seen.includes(text)) resolve(seen);
    });
  });

const cliEnv = (
  root: string,
  slots: number,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv => {
  const home = NodePath.join(root, "home");
  NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(home, "userdata", "settings.json"),
    JSON.stringify({ heavySlots: slots }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.T3_HEAVY_SLOT;
  return {
    ...env,
    T3CODE_HOME: home,
    T3CODE_HEAVY_QUEUE_DIR: NodePath.join(root, "queue"),
  };
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("t3 heavy CLI review 2: no worse off than running the command directly", () => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- process-boundary test is host-specific.
  it.skipIf(process.platform === "win32")(
    "stops the command when the caller SIGKILLs the wrapper's process group",
    async () => {
      const root = tempDir("t3-heavy-r2-pgkill-");
      const script =
        "console.log('ready:'+process.pid);process.on('SIGTERM',()=>{});setInterval(()=>{},1e3)";
      // Like a harness timeout that kills the tool's whole process group.
      const wrapper = NodeChildProcess.spawn(
        process.execPath,
        [BIN, "heavy", "--", process.execPath, "-e", script],
        { env: cliEnv(root, 1), stdio: ["ignore", "pipe", "ignore"], detached: true },
      );
      const seen = await firstText(wrapper.stdout, "ready:");
      const commandPid = Number(/ready:(\d+)/.exec(seen)![1]);
      // stdout closes once every process holding it, the command included, is gone.
      const stdoutClosed = new Promise<"command stopped">((resolve) =>
        wrapper.stdout.once("close", () => resolve("command stopped")),
      );
      process.kill(-wrapper.pid!, "SIGKILL");
      let guard: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        stdoutClosed,
        new Promise<"command still running">((resolve) => {
          guard = setTimeout(() => resolve("command still running"), 15_000);
        }),
      ]);
      clearTimeout(guard);
      // Cleanup: this pid is the command this test started.
      if (isAlive(commandPid)) process.kill(-commandPid, "SIGKILL");
      expect(outcome).toBe("command stopped");
    },
    60_000,
  );

  it("passes the caller's environment through, adding only T3_HEAVY_SLOT", async () => {
    const root = tempDir("t3-heavy-r2-env-");
    const env = cliEnv(root, 1, {
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      SPACED: "a b $c\nd",
    });
    const child = NodeChildProcess.spawnSync(
      process.execPath,
      [
        BIN,
        "heavy",
        "--",
        process.execPath,
        "-e",
        "process.stdout.write(JSON.stringify(process.env))",
      ],
      { env, encoding: "utf8" },
    );
    expect(child.status).toBe(0);
    const seen = JSON.parse(child.stdout) as Record<string, string>;
    const changed = [...new Set([...Object.keys(env), ...Object.keys(seen)])]
      .filter((key) => env[key] !== seen[key])
      .sort();
    expect(changed).toEqual(["T3_HEAVY_SLOT"]);
  }, 60_000);

  // oxlint-disable-next-line t3code/no-global-process-runtime -- process-boundary test is host-specific.
  it.runIf(process.platform === "darwin")(
    "leaves the controlling terminal reachable from the command",
    () => {
      const root = tempDir("t3-heavy-r2-tty-");
      const probe = "if : </dev/tty; then echo TTY_OK; else echo TTY_MISSING; fi";
      // macOS `script` gives the wrapper a pty as its controlling terminal.
      const result = NodeChildProcess.spawnSync(
        "script",
        ["-q", "/dev/null", process.execPath, BIN, "heavy", "--", "/bin/sh", "-c", probe],
        { env: cliEnv(root, 1), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(result.stdout).toContain("TTY_OK");
    },
    60_000,
  );
});
