// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - compares with node:child_process itself.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { supportsEnvChdir } from "@t3tools/shared/envTrampoline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { processEnds } from "@t3tools/shared/testing/processEnds";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";
import * as SpawnLauncher from "./SpawnLauncher.ts";

const launching = HostProcess.Platform.defaultValue() === "linux" && (await supportsEnvChdir());

const wrapped = NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const until = async (condition: () => boolean) => {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
};

const parentOf = (pid: number) =>
  Number(
    NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8")
      .replace(/^.*\) /s, "")
      .split(" ")[1],
  );

type Spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions,
) => NodeChildProcess.ChildProcess;
const nativeSpawn: Spawn = (command, args, options) =>
  NodeChildProcess.spawn(command, args, options);

/** Everything a caller of `spawn` can observe, in order. */
const observe = async (
  spawn: Spawn,
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions = {},
  use: (child: NodeChildProcess.ChildProcess) => void = (child) => child.stdin?.end(),
) => {
  const child = spawn(command, args, options);
  const events: Array<unknown> = [];
  child.on("spawn", () => events.push("spawn"));
  child.on("error", (error: NodeJS.ErrnoException) =>
    events.push(["error", error.code, error.syscall, error.message]),
  );
  child.on("exit", (code, signal) => events.push(["exit", code, signal]));
  child.on("close", (code, signal) => events.push(["close", code, signal]));
  // Not `once`, which rejects on the "error" of a failed start.
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  use(child);
  const [stdout, stderr] = await Promise.all([
    child.stdout ? NodeStreamConsumers.text(child.stdout) : undefined,
    child.stderr ? NodeStreamConsumers.text(child.stderr) : undefined,
    closed,
  ]);
  const { exitCode, signalCode, killed } = child;
  return { events, stdout, stderr, exitCode, signalCode, killed };
};

const launcherReady = Effect.promise(() => until(() => SpawnLauncher.launcherPid() !== undefined));

const layerLauncher = Layer.effectDiscard(Effect.andThen(SpawnLauncher.start, launcherReady));

layer(launching ? layerLauncher : Layer.empty, { excludeTestServices: true })(
  "SpawnLauncher",
  (it) => {
    const sh = (script: string) => ["/bin/sh", ["-c", script]] as const;

    it
      .skipIf(!launching)
      .each<
        [
          string,
          readonly [string, ReadonlyArray<string>],
          NodeChildProcess.SpawnOptions?,
          ((child: NodeChildProcess.ChildProcess) => void)?,
        ]
      >([
        ["output and exit code", sh("echo out; echo err >&2; exit 3")],
        ["a signal", sh("kill -9 $$")],
        ["ignored streams", sh("echo gone; exit 0"), { stdio: "ignore" }],
        ["mixed streams", sh("cat; echo gone >&2"), { stdio: ["ignore", "pipe", "ignore"] }],
        ["an exact environment", ["/usr/bin/env", []], { env: { A: "1", B: "two\nlines ü" } }],
        ["a missing file", ["/nonexistent/tool", []]],
        [
          "input written at once",
          ["/usr/bin/wc", ["-c"]],
          {},
          (child) => {
            child.stdin!.write("first ");
            child.stdin!.end(Buffer.alloc(5_000_000, 1));
          },
        ],
        [
          "a kill before the process is up",
          ["/usr/bin/sleep", ["30"]],
          {},
          (child) => void child.kill("SIGTERM"),
        ],
        [
          "blocking standard streams and no other descriptor",
          [
            "/usr/bin/python3",
            [
              "-c",
              "import os,fcntl,stat\nfor f in range(3): print(f, fcntl.fcntl(f, fcntl.F_GETFL) & os.O_NONBLOCK, stat.S_ISSOCK(os.fstat(f).st_mode))\nprint(sorted(int(f) for f in os.listdir('/proc/self/fd'))[3:-1])",
            ],
          ],
        ],
      ])("behaves as a native spawn: %s", async (_name, [command, args], options, use) => {
      const native = await observe(nativeSpawn, command, args, options, use);
      expect(await observe(SpawnLauncher.spawn, command, args, options, use)).toEqual(native);
    });

    it.skipIf(!launching)(
      "starts processes as children of the launcher, in their own session when detached",
      async () => {
        const child = SpawnLauncher.spawn("/usr/bin/sleep", ["30"], { detached: true });
        await NodeEvents.EventEmitter.once(child, "spawn");
        expect(parentOf(child.pid!)).toBe(SpawnLauncher.launcherPid());
        expect(parentOf(SpawnLauncher.launcherPid()!)).toBe(process.pid);
        process.kill(-child.pid!, "SIGKILL");
        expect(await NodeEvents.EventEmitter.once(child, "exit")).toEqual([null, "SIGKILL"]);
        expect(child.kill()).toBe(false);
      },
    );

    it.skipIf(!launching)("has connections ready for the next processes", async () => {
      const streams = (child: NodeChildProcess.ChildProcess) =>
        [child.stdin, child.stdout, child.stderr].map((stream) => stream as NodeNet.Socket);
      const start = () => SpawnLauncher.spawn("/usr/bin/true", [], {});
      const first = start();
      await NodeEvents.EventEmitter.once(first, "close");
      const next = [start(), start(), start()];
      expect(next.flatMap(streams).filter((socket) => socket.connecting)).toEqual([]);
      await Promise.all(next.map((child) => NodeEvents.EventEmitter.once(child, "close")));
    });

    it.skipIf(!launching)(
      "kills an aborted process and says so, as a native spawn does",
      async () => {
        const outcomes = [];
        for (const spawn of [nativeSpawn, SpawnLauncher.spawn]) {
          for (const abortedAtStart of [true, false]) {
            const controller = new AbortController();
            if (abortedAtStart) controller.abort();
            const seen = await observe(
              spawn,
              "/usr/bin/sleep",
              ["30"],
              { signal: controller.signal },
              (child) => child.on("spawn", () => controller.abort()),
            );
            outcomes.push(seen);
          }
        }
        const [first, ...others] = outcomes;
        expect(first?.signalCode).toBe("SIGTERM");
        for (const other of others) expect(other).toEqual(first);
      },
    );

    it.skipIf(!launching)("holds a writer back until its output is read", async () => {
      const child = SpawnLauncher.spawn(
        "/bin/sh",
        ["-c", "head -c 50000000 /dev/zero; echo done >&2"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let finished = false;
      child.stderr!.once("data", () => (finished = true));
      await NodeEvents.EventEmitter.once(child.stdout!, "readable");
      // A round trip through another process: far longer than an unblocked write would take.
      await observe(SpawnLauncher.spawn, "/usr/bin/sleep", ["0.3"]);
      expect(finished).toBe(false);
      expect((await NodeStreamConsumers.buffer(child.stdout!)).byteLength).toBe(50_000_000);
    });

    it.skipIf(!launching)("keeps unsupported options on the native spawn", async () => {
      const child = SpawnLauncher.spawn("/usr/bin/sleep", ["30"], {
        stdio: ["ignore", "ignore", "ignore", "pipe"],
      });
      expect(parentOf(child.pid!)).toBe(process.pid);
      child.kill();
      await NodeEvents.EventEmitter.once(child, "close");
    });

    it.effect.skipIf(!launching)("starts the commands of Effect's spawner", () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const handle = yield* spawner.spawn(
          ChildProcess.make("cat", [], { cwd: "/", env: { MARK: "1" }, extendEnv: true }),
        );
        expect(parentOf(Number(handle.pid))).toBe(SpawnLauncher.launcherPid());
        let environment: Array<string> = [];
        // Empty for a moment while `env` turns into `cat`.
        yield* Effect.promise(() =>
          until(() => {
            environment = NodeFS.readFileSync(`/proc/${handle.pid}/environ`, "utf8").split("\0");
            return environment.length > 1;
          }),
        );
        expect(environment).toContain("MARK=1");
        expect(environment).toContain(`PATH=${process.env.PATH}`);
        yield* Stream.run(Stream.encodeText(Stream.make("through")), handle.stdin);
        expect(yield* Stream.mkString(Stream.decodeText(handle.stdout))).toBe("through");
        expect(Number(yield* handle.exitCode)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(wrapped)),
    );

    it.effect.skipIf(!launching)("stops the whole process group when its scope closes", () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const grandchild = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make("/bin/sh", ["-c", "sleep 30 & echo $!; wait"]),
            );
            return Number(
              yield* handle.stdout
                .pipe(Stream.decodeText, Stream.splitLines, Stream.runHead)
                .pipe(Effect.flatMap(Effect.fromOption)),
            );
          }),
        );
        expect(yield* Effect.promise(() => processEnds(grandchild))).toBe(true);
      }).pipe(Effect.provide(wrapped)),
    );

    // Last: it replaces the launcher the tests above use.
    it.effect.skipIf(!launching)("survives the launcher's death", () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const running = yield* spawner.spawn(
          ChildProcess.make("/bin/sh", ["-c", "read line; echo got $line"]),
        );
        const launcher = SpawnLauncher.launcherPid()!;
        // Stopped, it leaves this start unanswered until it dies.
        process.kill(launcher, "SIGSTOP");
        const unanswered = yield* Effect.forkChild(
          spawner.string(ChildProcess.make("echo", ["again"])),
          { startImmediately: true },
        );
        yield* Effect.promise(() => observe(nativeSpawn, "/usr/bin/sleep", ["0.1"]));
        process.kill(launcher, "SIGKILL");
        expect(yield* Fiber.join(unanswered)).toBe("again\n");
        expect(SpawnLauncher.launcherPid()).toBeUndefined();
        expect(yield* spawner.string(ChildProcess.make("echo", ["native"]))).toBe("native\n");

        // The one that was running kept its streams, and its end is still noticed.
        expect(yield* running.isRunning).toBe(true);
        yield* Stream.run(Stream.encodeText(Stream.make("line\n")), running.stdin);
        expect(yield* Stream.mkString(Stream.decodeText(running.stdout))).toBe("got line\n");
        expect(Exit.isFailure(yield* Effect.exit(running.exitCode))).toBe(true);

        yield* launcherReady;
        expect(SpawnLauncher.launcherPid()).not.toBe(launcher);
        expect(yield* spawner.string(ChildProcess.make("echo", ["launched"]))).toBe("launched\n");
      }).pipe(Effect.scoped, Effect.provide(wrapped)),
    );
  },
);
