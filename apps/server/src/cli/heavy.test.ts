// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- real CLI process-boundary tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";

import { runHeavyCommand } from "../heavy/queue.ts";

const tempDir = useTempDirs();
const BIN = NodePath.resolve(import.meta.dirname, "../bin.ts");

const waitForFile = (filePath: string) =>
  new Promise<void>((resolve, reject) => {
    const directory = NodePath.dirname(filePath);
    const basename = NodePath.basename(filePath);
    let done = false;
    const finish = () => {
      if (done || !NodeFS.existsSync(filePath)) return;
      done = true;
      watcher.close();
      resolve();
    };
    const watcher = NodeFS.watch(directory, (_event, file) => {
      if (file === basename) finish();
    });
    watcher.once("error", reject);
    finish();
  });

const waitForCount = (directory: string, count: number) =>
  new Promise<void>((resolve, reject) => {
    let done = false;
    const check = () => {
      if (done || NodeFS.readdirSync(directory).length !== count) return;
      done = true;
      watcher.close();
      resolve();
    };
    const watcher = NodeFS.watch(directory, check);
    watcher.once("error", reject);
    check();
  });

const cliEnv = (root: string, slots: number, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  NodeFS.mkdirSync(NodePath.join(root, "home", "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "home", "userdata", "settings.json"),
    JSON.stringify({ heavySlots: slots }),
  );
  const env = { ...process.env, ...extra };
  delete env.T3_HEAVY_SLOT;
  delete env.T3_HEAVY_CALLER_ENV_B64;
  return {
    ...env,
    T3CODE_HOME: NodePath.join(root, "home"),
    T3CODE_HEAVY_QUEUE_DIR: NodePath.join(root, "queue"),
  };
};

const spawnCli = (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  options: { readonly detached?: boolean; readonly input?: string } = {},
) => {
  const child = NodeChildProcess.spawn(process.execPath, [BIN, "heavy", ...args], {
    env,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    detached: options.detached ?? false,
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (bytes: Buffer) => (stdout += bytes.toString("utf8")));
  child.stderr!.on("data", (bytes: Buffer) => (stderr += bytes.toString("utf8")));
  const closed = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  if (options.input !== undefined) {
    child.stdin!.end(options.input);
  }
  return { child, closed };
};

const nodeScript = (script: string) => [process.execPath, "-e", script] as const;
// oxlint-disable-next-line t3code/no-global-process-runtime -- process-boundary test is host-specific.
const isLinux = process.platform === "linux";

describe("t3 heavy lock-file CLI", () => {
  it("handles help, unknown flags and a missing command delimiter in the early parser", async () => {
    const root = tempDir("t3-heavy-parser-");
    const env = cliEnv(root, 1);
    const usage = "Usage: t3 heavy [--remote] -- <command>\n";
    const help = await spawnCli(["--help"], env).closed;
    expect({ code: help.code, stdout: help.stdout, stderr: help.stderr }).toEqual({
      code: 0,
      stdout: usage,
      stderr: "",
    });
    for (const args of [["--bogus"], [...nodeScript("process.exit(0)")]]) {
      const result = await spawnCli(args, env).closed;
      expect({ code: result.code, stdout: result.stdout, stderr: result.stderr }).toEqual({
        code: 64,
        stdout: "",
        stderr: usage,
      });
    }
  }, 30_000);

  it("never runs more than N commands under 3 x N concurrent starts", async () => {
    const root = tempDir("t3-heavy-concurrency-");
    const starts = NodePath.join(root, "starts");
    NodeFS.mkdirSync(starts);
    const env = cliEnv(root, 2);
    const total = 6;
    const script = `const fs=require("fs"),path=require("path");const i=process.argv[1],start=process.argv[2],release=process.argv[3];fs.writeFileSync(path.join(start,i),"");const base=path.basename(release),dir=path.dirname(release);const done=()=>{if(fs.existsSync(release)){fs.unlinkSync(path.join(start,i));process.exit(0)}};fs.watch(dir,(e,f)=>{if(f===base)done()});done();setInterval(()=>{},1000)`;
    const runners = Array.from({ length: total }, (_, index) => {
      const release = NodePath.join(root, `release-${index}`);
      return spawnCli(["--", ...nodeScript(script), String(index), starts, release], env, {
        detached: true,
      });
    });

    await waitForCount(starts, 2);
    expect(NodeFS.readdirSync(starts).length).toBe(2);
    const releaseStarted = () => {
      for (const file of NodeFS.readdirSync(starts)) {
        NodeFS.writeFileSync(NodePath.join(root, `release-${file}`), "go");
      }
    };
    releaseStarted();
    const watcher = NodeFS.watch(starts, releaseStarted);
    const results = await Promise.all(runners.map((runner) => runner.closed));
    watcher.close();
    expect(results.map((result) => result.code)).toEqual(Array(total).fill(0));
  }, 45_000);

  it("returns the lock tool's busy code as an ordinary command exit and runs once", async () => {
    const root = tempDir("t3-heavy-busy-code-");
    const marker = NodePath.join(root, "marker");
    const result = await spawnCli(
      [
        "--",
        ...nodeScript(
          `require("fs").appendFileSync(${JSON.stringify(marker)},"x");process.exit(75)`,
        ),
      ],
      cliEnv(root, 1),
    ).closed;
    expect(result.code).toBe(75);
    expect(NodeFS.readFileSync(marker, "utf8")).toBe("x");
  }, 30_000);

  it("passes through exit codes, signal death, arguments and standard input", async () => {
    const root = tempDir("t3-heavy-pass-through-");
    const env = cliEnv(root, 1);
    const exit7 = await spawnCli(["--", ...nodeScript("process.exit(7)")], env).closed;
    expect(exit7.code).toBe(7);
    const signaled = await spawnCli(
      ["--", ...nodeScript('process.kill(process.pid,"SIGTERM")')],
      env,
    ).closed;
    expect(signaled.code).toBe(143);

    const args = ["a b", 'x"y', "$HOME", "line1\nline2"];
    const echoed = await spawnCli(
      ["--", ...nodeScript("process.stdout.write(JSON.stringify(process.argv.slice(1)))"), ...args],
      env,
    ).closed;
    expect(echoed.code).toBe(0);
    expect(JSON.parse(echoed.stdout)).toEqual(args);

    const stdin = await spawnCli(
      [
        "--",
        ...nodeScript(
          'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(s))',
        ),
      ],
      env,
      { input: "stdin payload\n" },
    ).closed;
    expect(stdin.stdout).toBe("stdin payload\n");
  }, 45_000);

  it("stops the command and frees the slot when the wrapper group is SIGKILLed", async () => {
    const root = tempDir("t3-heavy-group-kill-");
    const env = cliEnv(root, 1);
    const ready = NodePath.join(root, "ready");
    const after = NodePath.join(root, "after");
    const holder = spawnCli(
      [
        "--",
        ...nodeScript(
          `require("fs").writeFileSync(${JSON.stringify(ready)},"");setInterval(()=>{},1000)`,
        ),
      ],
      env,
      { detached: true },
    );
    await waitForFile(ready);
    process.kill(-holder.child.pid!, "SIGKILL");
    await holder.closed;

    const second = await spawnCli(
      ["--", ...nodeScript(`require("fs").writeFileSync(${JSON.stringify(after)},"ran")`)],
      env,
    ).closed;
    expect(second.code).toBe(0);
    expect(NodeFS.readFileSync(after, "utf8")).toBe("ran");
  }, 30_000);

  it("SIGTERM to stage 1 alone stops the command, exits 143 and frees the slot", async () => {
    const root = tempDir("t3-heavy-stage-term-");
    const env = cliEnv(root, 1);
    const ready = NodePath.join(root, "ready");
    const after = NodePath.join(root, "after");
    const holder = spawnCli(
      [
        "--",
        ...nodeScript(
          `require("fs").writeFileSync(${JSON.stringify(ready)},"");setInterval(()=>{},1000)`,
        ),
      ],
      env,
    );
    await waitForFile(ready);
    const exited = new Promise<void>((resolve) => holder.child.once("exit", () => resolve()));
    holder.child.kill("SIGTERM");
    await exited;
    const result = await holder.closed;
    expect(result.code).toBe(143);

    const second = await spawnCli(
      ["--", ...nodeScript(`require("fs").writeFileSync(${JSON.stringify(after)},"ran")`)],
      env,
    ).closed;
    expect(second.code).toBe(0);
  }, 30_000);

  it("is independent of the caller's TZ and locale", async () => {
    const root = tempDir("t3-heavy-tz-locale-");
    for (const extra of [
      { TZ: "UTC", LC_ALL: "C" },
      { TZ: "Asia/Tokyo", LC_ALL: "C" },
      { TZ: "America/New_York", LC_ALL: "fr_FR.UTF-8" },
    ]) {
      const result = await spawnCli(
        ["--", ...nodeScript("process.exit(0)")],
        cliEnv(root, 1, extra),
      ).closed;
      expect(result.code).toBe(0);
    }
  }, 30_000);

  it("passes the caller environment through, adding only T3_HEAVY_SLOT", async () => {
    const root = tempDir("t3-heavy-environment-");
    const env = cliEnv(root, 1, {
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      SPACED: "a b $c\nd",
    });
    const result = await spawnCli(
      ["--", ...nodeScript("process.stdout.write(JSON.stringify(process.env))")],
      env,
    ).closed;
    expect(result.code).toBe(0);
    const seen = JSON.parse(result.stdout) as Record<string, string>;
    const changed = [...new Set([...Object.keys(env), ...Object.keys(seen)])]
      .filter((key) => env[key] !== seen[key])
      .sort();
    expect(changed).toEqual(["T3_HEAVY_SLOT"]);
  }, 30_000);

  it("restores shim-injected environment values", async () => {
    const root = tempDir("t3-heavy-shim-environment-");
    const env = cliEnv(root, 1, {
      ELECTRON_RUN_AS_NODE: "1",
      T3CODE_SHIM_UNSET_ELECTRON_RUN_AS_NODE: "1",
      T3CODE_SHIM_UNSET_T3CODE_HOME: "1",
      T3CODE_SHIM_PRIOR_T3CODE_CLI_PATH: "/caller/value",
    });
    const result = await spawnCli(
      ["--", ...nodeScript("process.stdout.write(JSON.stringify(process.env))")],
      env,
    ).closed;
    const seen = JSON.parse(result.stdout) as Record<string, string>;
    expect(seen.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(seen.T3CODE_HOME).toBeUndefined();
    expect(seen.T3CODE_CLI_PATH).toBe("/caller/value");
    expect(seen.T3_HEAVY_SLOT).toBe("1");
  }, 30_000);

  it("runs directly with the warning when the queue directory is unsafe", async () => {
    const root = tempDir("t3-heavy-unsafe-");
    const env = cliEnv(root, 1);
    const queue = NodePath.join(root, "queue");
    NodeFS.mkdirSync(queue, { mode: 0o777 });
    NodeFS.chmodSync(queue, 0o777);
    const result = await spawnCli(["--", ...nodeScript('console.log("direct")')], env).closed;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("direct\n");
    expect(result.stderr).toBe("t3 heavy: queue folder is not safe, running without a slot\n");
  }, 30_000);

  it("prints the waiting line only when it had to wait", async () => {
    const root = tempDir("t3-heavy-waiting-line-");
    const env = cliEnv(root, 1);
    const immediate = await spawnCli(["--", ...nodeScript("process.exit(0)")], env).closed;
    expect(immediate.stderr).toBe("");

    const ready = NodePath.join(root, "ready");
    const release = NodePath.join(root, "release");
    const holder = spawnCli(
      [
        "--",
        ...nodeScript(
          `const fs=require("fs");fs.writeFileSync(${JSON.stringify(ready)},"");fs.watch(${JSON.stringify(root)},(e,f)=>{if(f==="release")process.exit(0)});setInterval(()=>{},1000)`,
        ),
      ],
      env,
    );
    await waitForFile(ready);
    const waiter = spawnCli(["--", ...nodeScript("process.exit(0)")], env);
    const waiterSawWait = new Promise<void>((resolve) => {
      let seen = "";
      waiter.child.stderr!.on("data", (bytes) => {
        seen += bytes.toString();
        if (seen.includes("t3 heavy: waiting for a free slot\n")) resolve();
      });
    });
    await waiterSawWait;
    NodeFS.writeFileSync(release, "go");
    expect((await holder.closed).code).toBe(0);
    expect((await waiter.closed).code).toBe(0);
  }, 30_000);

  it("runs directly with one warning when the environment is too large to hand over", async () => {
    const root = tempDir("t3-heavy-large-env-");
    const env = cliEnv(root, 1, { T3_TEST_LARGE: "x".repeat(100 * 1024) });
    const result = await spawnCli(["--", ...nodeScript('console.log("direct")')], env).closed;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("direct\n");
    expect(result.stderr).toBe("t3 heavy: environment is too large, running without a slot\n");
  }, 30_000);

  it("exits 143 when SIGTERM reaches a waiting stage 1 before any ready line", async () => {
    const root = tempDir("t3-heavy-early-signal-");
    const env = cliEnv(root, 1);
    const ready = NodePath.join(root, "ready");
    const release = NodePath.join(root, "release");
    const marker = NodePath.join(root, "waiter-ran");
    const holder = spawnCli(
      [
        "--",
        ...nodeScript(
          `const fs=require("fs");fs.writeFileSync(${JSON.stringify(ready)},"");fs.watch(${JSON.stringify(root)},(e,f)=>{if(f==="release")process.exit(0)});setInterval(()=>{},1000)`,
        ),
      ],
      env,
    );
    await waitForFile(ready);
    const waiter = spawnCli(
      ["--", ...nodeScript(`require("fs").writeFileSync(${JSON.stringify(marker)},"ran")`)],
      env,
    );
    await new Promise<void>((resolve) => {
      let seen = "";
      waiter.child.stderr!.on("data", (bytes) => {
        seen += bytes.toString();
        if (seen.includes("t3 heavy: waiting for a free slot\n")) resolve();
      });
    });
    waiter.child.kill("SIGTERM");
    NodeFS.writeFileSync(release, "go");
    expect((await waiter.closed).code).toBe(143);
    expect(NodeFS.existsSync(marker)).toBe(false);
    expect((await holder.closed).code).toBe(0);
  }, 30_000);

  it("does not load the full CLI module graph for heavy", async () => {
    const root = tempDir("t3-heavy-fast-path-");
    const marker = NodePath.join(root, "loaded-bincli");
    const hook = NodePath.join(root, "hook.mjs");
    const register = NodePath.join(root, "register.mjs");
    NodeFS.writeFileSync(
      hook,
      `import fs from "node:fs";export async function load(url,context,nextLoad){if(url.includes("/binCli.ts"))fs.appendFileSync(process.env.HOOK_MARKER,url);return nextLoad(url,context)}`,
    );
    NodeFS.writeFileSync(
      register,
      `import module from "node:module";module.register(${JSON.stringify(NodeURL.pathToFileURL(hook).href)});`,
    );
    const env = cliEnv(root, 1, {
      NODE_OPTIONS: `--import ${NodeURL.pathToFileURL(register).href}`,
      HOOK_MARKER: marker,
    });
    const result = await spawnCli(["--", ...nodeScript("process.exit(0)")], env).closed;
    expect(result.code).toBe(0);
    expect(NodeFS.existsSync(marker)).toBe(false);
  }, 30_000);

  it.runIf(isLinux)(
    "treats flock's configured busy code as contention",
    async () => {
      const root = tempDir("t3-heavy-linux-busy-");
      const env = cliEnv(root, 1);
      const ready = NodePath.join(root, "ready");
      const release = NodePath.join(root, "release");
      const holder = spawnCli(
        [
          "--",
          ...nodeScript(
            `const fs=require("fs");fs.writeFileSync(${JSON.stringify(ready)},"");fs.watch(${JSON.stringify(root)},(e,f)=>{if(f==="release")process.exit(0)});setInterval(()=>{},1000)`,
          ),
        ],
        env,
      );
      await waitForFile(ready);
      const waiter = spawnCli(["--", ...nodeScript("process.exit(0)")], env);
      const waiting = new Promise<string>((resolve) => {
        let seen = "";
        waiter.child.stderr!.on("data", (bytes) => {
          seen += bytes.toString();
          if (seen.includes("t3 heavy: waiting for a free slot\n")) resolve("waiting");
        });
      });
      const closed = waiter.closed.then(() => "closed");
      expect(await Promise.race([waiting, closed])).toBe("waiting");
      NodeFS.writeFileSync(release, "go");
      expect((await holder.closed).code).toBe(0);
      expect((await waiter.closed).code).toBe(0);
    },
    30_000,
  );

  effectIt.effect("uses distinct warnings for missing and failing lock tools", () =>
    Effect.gen(function* () {
      const root = tempDir("t3-heavy-lock-warnings-");
      let stderr = "";
      const write = (bytes: Buffer) => {
        stderr += bytes.toString("utf8");
      };
      const base = {
        command: nodeScript("process.exit(0)"),
        stateDir: NodePath.join(root, "queue"),
        slots: 1,
        environment: {},
        stderr: write,
      } as const;
      const missing = yield* runHeavyCommand({ ...base, lockTool: null });
      expect(missing.exitCode).toBe(0);
      expect(stderr).toBe("t3 heavy: lock tool is not available, running without a slot\n");

      stderr = "";
      const failing = yield* runHeavyCommand({
        ...base,
        lockTool: {
          command: NodePath.join(root, "missing-lock-tool"),
          busyCode: 75,
          argsBeforeFile: [],
        },
      });
      expect(failing.exitCode).toBe(0);
      expect(stderr).toBe("t3 heavy: lock tool failed, running without a slot\n");
    }),
  );

  it("runs nested heavy commands directly and missing commands exit 127", async () => {
    const root = tempDir("t3-heavy-nested-");
    const nested = await spawnCli(
      ["--", process.execPath, BIN, "heavy", "--", ...nodeScript('console.log("inner")')],
      cliEnv(root, 1),
    ).closed;
    expect(nested.code).toBe(0);
    expect(nested.stdout).toBe("inner\n");
    expect(nested.stderr).toBe("");

    const ready = NodePath.join(root, "held-ready");
    const release = NodePath.join(root, "release-holder");
    const holder = spawnCli(
      [
        "--",
        ...nodeScript(
          `const fs=require("fs");fs.writeFileSync(${JSON.stringify(ready)},"");fs.watch(${JSON.stringify(root)},(e,f)=>{if(f==="release-holder")process.exit(0)});setInterval(()=>{},1000)`,
        ),
      ],
      cliEnv(root, 1),
    );
    await waitForFile(ready);
    const missingPath = NodePath.join(root, "no-such-command");
    const missing = await spawnCli(["--", missingPath], cliEnv(root, 1)).closed;
    expect(missing.code).toBe(127);
    expect(missing.stderr).toBe(`t3 heavy: command not found: ${missingPath}\n`);
    NodeFS.writeFileSync(release, "go");
    expect((await holder.closed).code).toBe(0);
  }, 30_000);
});
