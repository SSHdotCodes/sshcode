// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- check 4 proofs at the process boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";

const tempDir = useTempDirs();
const BIN = NodePath.resolve(import.meta.dirname, "../bin.ts");
// oxlint-disable-next-line t3code/no-global-process-runtime -- process-boundary test is host-specific.
const isPosix = process.platform !== "win32";

const cliEnv = (root: string): NodeJS.ProcessEnv => {
  const home = NodePath.join(root, "home");
  NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(home, "userdata", "settings.json"),
    JSON.stringify({ heavySlots: 1 }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.T3_HEAVY_SLOT;
  delete env.T3_HEAVY_CALLER_ENV_B64;
  return { ...env, T3CODE_HOME: home, T3CODE_HEAVY_QUEUE_DIR: NodePath.join(root, "queue") };
};

/**
 * A command that prints its parent (stage 2) once running, then on SIGINT, SIGTERM or SIGHUP
 * takes a second to shut down, writes "done" and exits 0, like a test runner closing workers.
 * With `ignoreInt` it ignores SIGINT and finishes on its own a second after it got one.
 * With `signals` it goes on until so many have reached it, however long the test takes to send them.
 */
const slowStopper = (log: string, { ignoreInt = false, signals = 1 } = {}) =>
  `const fs=require("fs");const log=${JSON.stringify(log)};let left=${signals};
   const stop=(s)=>{fs.appendFileSync(log,s+"\\n");if(--left===0)setTimeout(()=>{fs.appendFileSync(log,"done\\n");process.exit(0)},1000)};
   process.on("SIGTERM",()=>stop("TERM"));process.on("SIGHUP",()=>stop("HUP"));
   process.on("SIGINT",()=>stop(${ignoreInt ? '"INT ignored"' : '"INT"'}));
   console.log("ready "+process.ppid);setInterval(()=>{},1000)`;

const startWrapper = (root: string, script: string) => {
  const wrapper = NodeChildProcess.spawn(
    process.execPath,
    [BIN, "heavy", "--", process.execPath, "-e", script],
    { env: cliEnv(root), stdio: ["ignore", "pipe", "ignore"], detached: true },
  );
  const stage2 = new Promise<number>((resolve) => {
    let seen = "";
    wrapper.stdout.on("data", (bytes: Buffer) => {
      seen += bytes.toString("utf8");
      const match = /ready (\d+)/.exec(seen);
      if (match !== null) resolve(Number(match[1]));
    });
  });
  // Read the command's log at the moment the wrapper exits.
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    wrapper.once("exit", (code, signal) => resolve({ code, signal })),
  );
  return { wrapper, stage2, exited };
};

const logAt = (log: string) => (NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "");

describe("t3 heavy check 4: the wrapper outlives the command it started", () => {
  it.runIf(isPosix)(
    "SIGTERM to the whole group: the wrapper waits for a command that takes time to stop",
    async () => {
      const root = tempDir("t3-heavy-c4-group-term-");
      const log = NodePath.join(root, "log");
      const run = startWrapper(root, slowStopper(log));
      await run.stage2;
      process.kill(-run.wrapper.pid!, "SIGTERM");
      const exit = await run.exited;
      const seen = logAt(log);
      expect(exit).toEqual({ code: 0, signal: null });
      expect(seen.split("\n").filter((line) => line === "TERM").length).toBeGreaterThanOrEqual(1);
      expect(seen).toContain("done\n");
    },
    60_000,
  );

  it.runIf(isPosix)(
    "Ctrl-C to the group with a command that ignores SIGINT: the wrapper returns its status",
    async () => {
      const root = tempDir("t3-heavy-c4-group-int-");
      const log = NodePath.join(root, "log");
      const run = startWrapper(root, slowStopper(log, { ignoreInt: true }));
      await run.stage2;
      process.kill(-run.wrapper.pid!, "SIGINT");
      const exit = await run.exited;
      const seen = logAt(log);
      expect({ exit, seen }).toEqual({
        exit: { code: 0, signal: null },
        seen: "INT ignored\ndone\n",
      });
    },
    60_000,
  );

  it.runIf(isPosix)(
    "two SIGTERMs to stage 1 alone: the wrapper still waits for the command",
    async () => {
      const root = tempDir("t3-heavy-c4-twice-1-");
      const log = NodePath.join(root, "log");
      const run = startWrapper(root, slowStopper(log, { signals: 2 }));
      await run.stage2;
      process.kill(run.wrapper.pid!, "SIGTERM");
      // The first forward has reached the command before the second signal is sent.
      await new Promise<void>((resolve) => {
        const watcher = NodeFS.watch(root, () => {
          if (logAt(log).includes("TERM")) {
            watcher.close();
            resolve();
          }
        });
        if (logAt(log).includes("TERM")) {
          watcher.close();
          resolve();
        }
      });
      process.kill(run.wrapper.pid!, "SIGTERM");
      const exit = await run.exited;
      const seen = logAt(log);
      expect(exit).toEqual({ code: 0, signal: null });
      expect(seen.split("\n").filter((line) => line === "TERM").length).toBe(2);
      expect(seen).toContain("done\n");
    },
    60_000,
  );

  it.runIf(isPosix)(
    "two SIGTERMs to stage 2 alone: the wrapper still waits for the command",
    async () => {
      const root = tempDir("t3-heavy-c4-twice-2-");
      const log = NodePath.join(root, "log");
      const run = startWrapper(root, slowStopper(log, { signals: 2 }));
      const stage2 = await run.stage2;
      process.kill(stage2, "SIGTERM");
      await new Promise<void>((resolve) => {
        const watcher = NodeFS.watch(root, () => {
          if (logAt(log).includes("TERM")) {
            watcher.close();
            resolve();
          }
        });
        if (logAt(log).includes("TERM")) {
          watcher.close();
          resolve();
        }
      });
      process.kill(stage2, "SIGTERM");
      const exit = await run.exited;
      const seen = logAt(log);
      expect(exit).toEqual({ code: 0, signal: null });
      expect(seen.split("\n").filter((line) => line === "TERM").length).toBe(2);
      expect(seen).toContain("done\n");
    },
    60_000,
  );
});
