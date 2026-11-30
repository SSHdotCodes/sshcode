// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- review 3 proofs at the process boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";

const tempDir = useTempDirs();
const BIN = NodePath.resolve(import.meta.dirname, "../bin.ts");
// oxlint-disable-next-line t3code/no-global-process-runtime -- process-boundary test is host-specific.
const isLinux = process.platform === "linux";
// oxlint-disable-next-line t3code/no-global-process-runtime -- process-boundary test is host-specific.
const isPosix = process.platform !== "win32";

const cliEnv = (root: string, slots: number): NodeJS.ProcessEnv => {
  const home = NodePath.join(root, "home");
  NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(home, "userdata", "settings.json"),
    JSON.stringify({ heavySlots: slots }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.T3_HEAVY_SLOT;
  delete env.T3_HEAVY_CALLER_ENV_B64;
  return { ...env, T3CODE_HOME: home, T3CODE_HEAVY_QUEUE_DIR: NodePath.join(root, "queue") };
};

const flockFree = (slotFile: string) =>
  NodeChildProcess.spawnSync("flock", ["-n", slotFile, "true"]).status === 0;

const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
};

describe("t3 heavy review 3", () => {
  it.runIf(isLinux)(
    "a background process the command leaves behind does not keep the slot (flock)",
    () => {
      const root = tempDir("t3-heavy-r3-daemon-");
      // Like a build tool that starts a long-lived server and exits.
      const script =
        'const c=require("child_process").spawn("sleep",["60"],{detached:true,stdio:"ignore"});c.unref();console.log(c.pid)';
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [BIN, "heavy", "--", process.execPath, "-e", script],
        { env: cliEnv(root, 1), encoding: "utf8" },
      );
      const daemon = Number(result.stdout.trim());
      try {
        expect(result.status).toBe(0);
        // The command has exited; its slot must be free for the next caller.
        expect(flockFree(NodePath.join(root, "queue", "slot-1"))).toBe(true);
      } finally {
        if (daemon > 0) kill(daemon);
      }
    },
    60_000,
  );

  it.runIf(isLinux)(
    "the command inherits neither the slot lock nor the ready pipe",
    () => {
      const root = tempDir("t3-heavy-r3-fds-");
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [
          BIN,
          "heavy",
          "--",
          "/bin/sh",
          "-c",
          'for f in /proc/$$/fd/*; do n=${f##*/}; [ "$n" -gt 2 ] && readlink "$f"; done; true',
        ],
        { env: cliEnv(root, 1), encoding: "utf8" },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain("slot-");
      expect(result.stdout).not.toContain("pipe:");
    },
    60_000,
  );

  it.runIf(isPosix)(
    "one SIGINT to the whole group (Ctrl-C) reaches the command once, as without the wrapper",
    async () => {
      const root = tempDir("t3-heavy-r3-ctrlc-");
      const log = NodePath.join(root, "signals");
      const script = `const fs=require("fs");process.on("SIGINT",()=>{fs.appendFileSync(${JSON.stringify(log)},"INT\\n");setTimeout(()=>process.exit(130),1000)});console.log("ready");setInterval(()=>{},1000)`;
      const wrapper = NodeChildProcess.spawn(
        process.execPath,
        [BIN, "heavy", "--", process.execPath, "-e", script],
        { env: cliEnv(root, 1), stdio: ["ignore", "pipe", "ignore"], detached: true },
      );
      await new Promise<void>((resolve) => {
        let seen = "";
        wrapper.stdout.on("data", (bytes: Buffer) => {
          seen += bytes.toString("utf8");
          if (seen.includes("ready")) resolve();
        });
      });
      const exited = new Promise<number | null>((resolve) =>
        wrapper.once("exit", (code) => resolve(code)),
      );
      // A terminal sends SIGINT to every process in the foreground group.
      process.kill(-wrapper.pid!, "SIGINT");
      expect(await exited).toBe(130);
      expect(NodeFS.readFileSync(log, "utf8")).toBe("INT\n");
    },
    60_000,
  );
});
