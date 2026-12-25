import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { processEnds } from "@t3tools/shared/testing/processEnds";
import {
  AGY_USAGE_ARGS,
  AGY_USAGE_FRESH_MS,
  type AgyUsageRead,
  agySupportsUsage,
  agyUsageToLimits,
  makeAgyUsageProbe,
  parseAgyUsageOutput,
  runAgyUsageCommand,
} from "./antigravityCliUsageLimits.ts";
import { USAGE_LIMIT_STALE_AFTER_MS } from "./usageLimitFreshness.ts";

const checkedAt = "2026-11-28T22:00:00.000Z";

/** agy 1.5.18's reply, including fields that must never be read. */
const usageReply = (overrides: { readonly thirdParty?: object } = {}) =>
  JSON.stringify({
    status: "SUCCESS",
    conversation_id: "",
    num_turns: 0,
    duration_seconds: 0.9,
    response: "account details that must not be read",
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        description: "Usage limits",
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: ...",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                description: "...",
                window: "weekly",
                remaining_fraction: 0.7569,
                reset_time: "2026-12-03T07:28:41Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                description: "...",
                window: "5h",
                remaining_fraction: 0.9353,
                reset_time: "2026-11-28T23:22:48Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "...",
            buckets: [
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
                ...overrides.thirdParty,
              },
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
          // A group a later agy might add.
          {
            name: "Future",
            buckets: [
              { id: "future-daily", window: "daily", remaining_fraction: 0.5 },
              { id: "broken", window: "weekly" },
            ],
          },
        ],
      },
    },
  });

const limitsOf = (stdout: string, models?: ReadonlyArray<string>) =>
  agyUsageToLimits(parseAgyUsageOutput(stdout), checkedAt, models);

describe("agy /usage mapping", () => {
  it("maps Gemini's windows and hides an unused Claude and GPT group", () => {
    const limits = limitsOf(usageReply());
    expect(limits.unavailable).toBeUndefined();
    expect(limits.windows).toEqual([
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini · 5-hour",
        usedPercent: expect.closeTo(6.47, 5),
        limited: false,
        windowDurationMins: 300,
        resetsAt: "2026-11-28T23:22:48.000Z",
      },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: expect.closeTo(24.31, 5),
        limited: false,
        windowDurationMins: 10_080,
        resetsAt: "2026-12-03T07:28:41.000Z",
      },
    ]);
  });

  it("shows the Claude and GPT group once used, without the 1970 placeholder reset", () => {
    const limits = limitsOf(
      usageReply({ thirdParty: { remaining_fraction: 0, reset_time: "2026-12-01T00:00:00Z" } }),
      ["gemini-4-neon", "claude-opus-5-5", "gpt-oss-120b-medium"],
    );
    const byId = new Map(limits.windows.map((window) => [window.id, window]));
    expect(byId.get("3p-weekly")).toMatchObject({
      label: "Claude & GPT · Weekly",
      usedPercent: 100,
      limited: true,
      resetsAt: "2026-12-01T00:00:00.000Z",
      modelIds: ["claude-opus-5-5", "gpt-oss-120b-medium"],
    });
    expect(byId.get("3p-5h")).toMatchObject({ usedPercent: 0, limited: false });
    expect(byId.get("3p-5h")).not.toHaveProperty("resetsAt");
    expect(byId.get("gemini-weekly")?.modelIds).toEqual(["gemini-4-neon"]);
    expect(byId.has("future-daily")).toBe(false);
  });

  it("reads a reply that ran a model turn or named another command as unsupported", () => {
    const reply = JSON.parse(usageReply());
    for (const changed of [
      { ...reply, num_turns: 1, command: undefined },
      { ...reply, command: { ...reply.command, name: "help" } },
    ]) {
      expect(limitsOf(JSON.stringify(changed)).unavailable).toEqual({
        reason: "unsupported",
        message: "Google doesn't share limits with apps yet",
      });
    }
  });

  it("reports malformed output, an error status or missing Gemini windows as a failed read", () => {
    const reply = JSON.parse(usageReply());
    for (const stdout of [
      "",
      "not json",
      "{",
      JSON.stringify({ ...reply, status: "ERROR" }),
      JSON.stringify({ ...reply, command: { name: "usage", data: { groups: "x" } } }),
      JSON.stringify({ ...reply, command: { name: "usage", data: { groups: [] } } }),
    ]) {
      expect(limitsOf(stdout).unavailable).toEqual({
        reason: "probeFailed",
        message: "Antigravity could not report usage limits.",
      });
    }
  });

  it("knows which agy versions have /usage", () => {
    expect(agySupportsUsage("1.5.18\n")).toBe(true);
    expect(agySupportsUsage("agy 1.6.0")).toBe(true);
    expect(agySupportsUsage("1.5.17")).toBe(false);
    expect(agySupportsUsage("0.9.99")).toBe(false);
    expect(agySupportsUsage("unknown")).toBeUndefined();
  });
});

const handle = (stdout: string, exitCode: Effect.Effect<number> = Effect.succeed(0)) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: exitCode.pipe(Effect.map(ChildProcessSpawner.ExitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.encodeText(Stream.make(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const fakeAgy = (reply: (args: ReadonlyArray<string>) => ReturnType<typeof handle>) => {
  const calls: Array<{
    readonly args: ReadonlyArray<string>;
    readonly options: ChildProcess.StandardCommand["options"];
  }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("unexpected command");
      calls.push({ args: command.args, options: command.options });
      return reply(command.args);
    }),
  );
  return { calls, spawner };
};

const run = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  runAgyUsageCommand({
    executablePath: "/usr/bin/agy",
    cwd: "/tmp/neutral",
    env: { GOOGLE_CLOUD_PROJECT: "proj", GEMINI_HOME: "/profile" },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

describe("agy /usage command", () => {
  it.effect("runs /usage in the chat environment with auto-update off and stdin closed", () =>
    Effect.gen(function* () {
      const agy = fakeAgy((args) => handle(args[0] === "--version" ? "1.5.19\n" : usageReply()));
      const read = yield* run(agy.spawner);
      expect(read._tag).toBe("Buckets");
      expect(agy.calls.map((call) => call.args)).toEqual([["--version"], [...AGY_USAGE_ARGS]]);
      expect(agy.calls[1]?.options).toMatchObject({
        cwd: "/tmp/neutral",
        extendEnv: false,
        stdin: "ignore",
        env: {
          GOOGLE_CLOUD_PROJECT: "proj",
          GEMINI_HOME: "/profile",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        },
      });
    }),
  );

  it.effect("never sends /usage to an agy that predates it", () =>
    Effect.gen(function* () {
      const agy = fakeAgy(() => handle("1.5.17\n"));
      expect(yield* run(agy.spawner)).toEqual({ _tag: "Unsupported" });
      expect(agy.calls).toHaveLength(1);
    }),
  );

  it.effect("treats a non-zero exit as a failed read", () =>
    Effect.gen(function* () {
      const agy = fakeAgy((args) =>
        args[0] === "--version" ? handle("1.5.19") : handle("signed out", Effect.succeed(1)),
      );
      expect(yield* run(agy.spawner)).toEqual({ _tag: "Failed" });
    }),
  );

  it.effect("gives up after the timeout", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const agy = fakeAgy((args) =>
        args[0] === "--version"
          ? handle("1.5.19")
          : handle("", Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
      );
      const fiber = yield* run(agy.spawner).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("20 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({ _tag: "Failed" });
    }),
  );
});

const buckets: AgyUsageRead = {
  _tag: "Buckets",
  buckets: [{ id: "gemini-weekly", window: "weekly", remainingFraction: 0.5 }],
};

const makeProbe = Effect.fn("makeProbe")(function* (results: ReadonlyArray<AgyUsageRead>) {
  const reads = yield* Ref.make(0);
  const probe = yield* makeAgyUsageProbe({
    read: Ref.getAndUpdate(reads, (count) => count + 1).pipe(
      Effect.map((count) => results[Math.min(count, results.length - 1)]!),
    ),
  });
  return { ...probe, reads };
});

// A stand-in agy on the real process spawner: checks stdin is closed and leaves a grandchild
// running while it hangs, so the timeout has a process tree to kill.
const FAKE_AGY = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.5.19; exit 0; fi
if read -r line; then echo "stdin was open"; exit 3; fi
if [ -n "$AGY_HANG" ]; then
  sleep 30 &
  echo $$ $! > "$AGY_PIDS"
  wait
fi
cat "$AGY_REPLY"
`;

describe("agy /usage command on real processes", () => {
  const setup = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
    const agy = path.join(dir, "agy");
    yield* fs.writeFileString(agy, FAKE_AGY);
    yield* fs.chmod(agy, 0o755);
    yield* fs.writeFileString(path.join(dir, "reply.json"), usageReply());
    const env = {
      PATH: process.env.PATH,
      AGY_REPLY: path.join(dir, "reply.json"),
      AGY_PIDS: path.join(dir, "pids"),
    };
    return { fs, dir, agy, env, pids: env.AGY_PIDS };
  });

  it.live("reads the reply with stdin closed", () =>
    Effect.gen(function* () {
      const { agy, dir, env } = yield* setup;
      const read = yield* runAgyUsageCommand({ executablePath: agy, cwd: dir, env });
      expect(read._tag).toBe("Buckets");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("kills the whole process tree when the read times out", () =>
    Effect.gen(function* () {
      const { agy, dir, env, fs, pids } = yield* setup;
      const reading = yield* runAgyUsageCommand({
        executablePath: agy,
        cwd: dir,
        env: { ...env, AGY_HANG: "1" },
        timeout: "1 second",
      }).pipe(Effect.forkChild);
      // The test's clock stands still until the real program and its child run.
      const [shell, sleeper] = yield* fs.readFileString(pids).pipe(
        Effect.filterOrFail((text) => text.endsWith("\n")),
        Effect.map((text) => text.trim().split(" ").map(Number)),
        Effect.retry(Schedule.spaced("20 millis")),
        TestClock.withLive,
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(reading)).toEqual({ _tag: "Failed" });
      expect(yield* Effect.promise(() => processEnds(shell!))).toBe(true);
      expect(yield* Effect.promise(() => processEnds(sleeper!))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("agy /usage probe", () => {
  it.effect("a manual quota read bypasses the interval and joins a read already running", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const reads = yield* Ref.make(0);
      const { probe, fresh } = yield* makeAgyUsageProbe({
        read: Effect.gen(function* () {
          const n = yield* Ref.updateAndGet(reads, (n) => n + 1);
          if (n > 1) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }
          return buckets;
        }),
      });
      yield* probe;
      yield* probe;
      expect(yield* Ref.get(reads)).toBe(1);
      const first = yield* fresh.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const second = yield* fresh.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(first)).toEqual(yield* Fiber.join(second));
      yield* probe;
      expect(yield* Ref.get(reads)).toBe(2);
      yield* fresh;
      expect(yield* Ref.get(reads)).toBe(3);
    }),
  );

  it.effect("reuses a good reading for a while and runs one read at a time", () =>
    Effect.gen(function* () {
      const probe = yield* makeProbe([buckets]);
      yield* Effect.all([probe.probe, probe.probe, probe.probe], { concurrency: "unbounded" });
      expect(yield* Ref.get(probe.reads)).toBe(1);
      yield* TestClock.adjust(AGY_USAGE_FRESH_MS - 1);
      yield* probe.probe;
      expect(yield* Ref.get(probe.reads)).toBe(1);
      yield* TestClock.adjust(1);
      yield* probe.probe;
      expect(yield* Ref.get(probe.reads)).toBe(2);
      // Asked for every ten minutes, a reading must never count as old.
      expect(AGY_USAGE_FRESH_MS).toBeLessThan(USAGE_LIMIT_STALE_AFTER_MS);
    }),
  );

  it.effect("backs off further after each failure", () =>
    Effect.gen(function* () {
      const probe = yield* makeProbe([{ _tag: "Failed" }]);
      yield* probe.probe;
      yield* TestClock.adjust("1 minute");
      yield* probe.probe;
      expect(yield* Ref.get(probe.reads)).toBe(2);
      yield* TestClock.adjust("4 minutes");
      yield* probe.probe;
      expect(yield* Ref.get(probe.reads)).toBe(2);
      yield* TestClock.adjust("1 minute");
      yield* probe.probe;
      expect(yield* Ref.get(probe.reads)).toBe(3);
    }),
  );

  it.effect("reads anew after clear", () =>
    Effect.gen(function* () {
      const probe = yield* makeProbe([buckets, { _tag: "Failed" }]);
      expect((yield* probe.probe).read).toEqual(buckets);
      yield* probe.clear;
      expect((yield* probe.probe).read).toEqual({ _tag: "Failed" });
      expect(yield* Ref.get(probe.reads)).toBe(2);
    }),
  );
});
