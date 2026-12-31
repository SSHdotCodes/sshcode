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
  options: {
    readonly detached?: boolean;
    readonly input?: string;
    readonly holdOpen?: boolean;
  } = {},
) => {
  const child = NodeChildProcess.spawn(process.execPath, [BIN, "heavy", ...args], {
    env,
    stdio: [options.input === undefined && !options.holdOpen ? "ignore" : "pipe", "pipe", "pipe"],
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
/** The real command reports startup on stdout and holds its slot until stdin is released. */
const holdSlot = (env: NodeJS.ProcessEnv, detached = false, marker?: string) => {
  const command = nodeScript(`
    const fs = require("node:fs");
    const marker = process.argv[1];
    if (marker) fs.writeFileSync(marker, "");
    process.stdin.resume();
    process.stdin.once("end", () => {
      if (marker) fs.unlinkSync(marker);
      process.exit(0);
    });
    console.log("ready");
  `);
  const run = spawnCli(["--", ...command, marker ?? ""], env, { detached, holdOpen: true });
  const ready = new Promise<void>((resolve, reject) => {
    let text = "";
    run.child.stdout!.on("data", (bytes) => {
      text += bytes.toString();
      if (text.includes("ready\n")) resolve();
    });
    run.child.once("close", () => reject(new Error("Command closed before it was ready")));
  });
  return { ...run, ready, release: () => run.child.stdin!.end() };
};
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
    const runners = Array.from({ length: total }, (_, index) =>
      holdSlot(env, true, NodePath.join(starts, String(index))),
    );
    const bothRunning = Promise.withResolvers<number>();
    let started = 0;
    const results = await Promise.all(
      runners.map(async (runner) => {
        await runner.ready;
        if (++started === 2) {
          bothRunning.resolve(NodeFS.readdirSync(starts).length);
        }
        await bothRunning.promise;
        const running = NodeFS.readdirSync(starts).length;
        runner.release();
        expect(running).toBeLessThanOrEqual(2);
        return runner.closed;
      }),
    );
    expect(await bothRunning.promise).toBe(2);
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
    const after = NodePath.join(root, "after");
    const holder = holdSlot(env, true);
    await holder.ready;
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
    const after = NodePath.join(root, "after");
    const holder = holdSlot(env);
    await holder.ready;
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

    const holder = holdSlot(env);
    await holder.ready;
    const waiter = spawnCli(["--", ...nodeScript("process.exit(0)")], env);
    const waiterSawWait = new Promise<void>((resolve) => {
      let seen = "";
      waiter.child.stderr!.on("data", (bytes) => {
        seen += bytes.toString();
        if (seen.includes("t3 heavy: waiting for a free slot\n")) resolve();
      });
    });
    await waiterSawWait;
    holder.release();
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
    const marker = NodePath.join(root, "waiter-ran");
    const holder = holdSlot(env);
    await holder.ready;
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
    holder.release();
    expect((await waiter.closed).code).toBe(143);
    expect(NodeFS.existsSync(marker)).toBe(false);
    expect((await holder.closed).code).toBe(0);
  }, 30_000);

  it("runs the command for a waiter from the version before, which sends no go", async () => {
    const env = cliEnv(tempDir("t3-heavy-older-waiter-"), 1);
    const child = NodeChildProcess.spawn(
      process.execPath,
      [BIN, "heavy", "--stage2", "--", ...nodeScript("process.exit(7)")],
      {
        env: {
          ...env,
          T3_HEAVY_CALLER_ENV_B64: Buffer.from(JSON.stringify(env)).toString("base64"),
        },
        stdio: ["ignore", "ignore", "ignore", "pipe"],
      },
    );
    let report = "";
    child.stdio[3]!.on("data", (bytes: Buffer) => (report += bytes.toString("utf8")));
    const code = await new Promise((resolve) => child.once("close", resolve));
    expect([code, report]).toEqual([7, `ready ${child.pid}\nexit 7\n`]);
  }, 30_000);

  it.runIf(isLinux)(
    "aborts before starting the command when SIGTERM arrives mid-slot-acquisition",
    async () => {
      const root = tempDir("t3-heavy-mid-acquire-signal-");
      const marker = NodePath.join(root, "command-ran");
      const slowLock = NodePath.join(root, "slow-flock.sh");
      NodeFS.writeFileSync(
        slowLock,
        `#!/bin/sh\necho lock-started >&2\nsleep 0.2\nexec /usr/bin/flock "$@"\n`,
        { mode: 0o755 },
      );
      const runnerScript = `
        import * as Effect from "effect/Effect";
        import { runHeavyCommand } from ${JSON.stringify(NodePath.resolve(import.meta.dirname, "../heavy/queue.ts"))};
        process.argv[1] = ${JSON.stringify(BIN)};
        const result = await Effect.runPromise(runHeavyCommand({
          command: ["/bin/sh", "-c", "echo ran > " + ${JSON.stringify(marker)}],
          stateDir: ${JSON.stringify(NodePath.join(root, "queue"))},
          slots: 1,
          lockTool: { command: ${JSON.stringify(slowLock)}, busyCode: 75, argsBeforeFile: ["-n", "-E", "75"] },
          environment: { ...process.env },
        }));
        process.exitCode = result.exitCode;
      `;
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["--input-type=module", "-e", runnerScript],
        {
          cwd: NodePath.resolve(import.meta.dirname, "../.."),
          env: cliEnv(root, 1),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const lockStarted = new Promise<void>((resolve) => {
        let seen = "";
        child.stderr.on("data", (bytes: Buffer) => {
          seen += bytes.toString("utf8");
          if (seen.includes("lock-started\n")) resolve();
        });
      });
      const closed = new Promise<number | null>((resolve) =>
        child.once("close", (code) => resolve(code)),
      );
      await lockStarted;
      child.kill("SIGTERM");
      expect(await closed).toBe(143);
      expect(NodeFS.existsSync(marker)).toBe(false);
    },
    30_000,
  );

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
      const holder = holdSlot(env);
      await holder.ready;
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
      holder.release();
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

    const holder = holdSlot(cliEnv(root, 1));
    await holder.ready;
    const missingPath = NodePath.join(root, "no-such-command");
    const missing = await spawnCli(["--", missingPath], cliEnv(root, 1)).closed;
    expect(missing.code).toBe(127);
    expect(missing.stderr).toBe(`t3 heavy: command not found: ${missingPath}\n`);
    holder.release();
    expect((await holder.closed).code).toBe(0);
  }, 30_000);
});
