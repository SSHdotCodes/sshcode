import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The fixture adapts native stdio events to the PTY callbacks.
import * as NodeChildProcess from "node:child_process";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { makeMuseAuth, parseMuseDeviceCode } from "./auth.ts";

const prompt = "Log in with your Meta account: approve a code in your browser.";
const url = "https://accounts.example.test/device";
const userCode = "ABCD-EFGH";
const challenge = `${prompt}\n${url}\nCode: ${userCode}\n`;
const owner = "test-session";
const environment = {
  MUSE_AUTH_PATH: "/fixture/muse/auth.json",
  XDG_CONFIG_HOME: "/fixture/config",
  XDG_DATA_HOME: "/fixture/data",
};

it("parses the Muse prompt, link and code", () => {
  expect(parseMuseDeviceCode(challenge)).toEqual({ url, userCode });
});

it("ignores extra output and accepts a standalone code line", () => {
  const output = `Preparing login\n${prompt}\nOpen this link: ${url}\nWaiting for approval…\n${userCode}\nMore progress\n`;
  expect(parseMuseDeviceCode(output)).toEqual({ url, userCode });
  expect(parseMuseDeviceCode(output.replace("https:", "http:"))).toBeUndefined();
  expect(parseMuseDeviceCode(`${url}\nCode: ${userCode}`)).toBeUndefined();
});

const coloredChallenge = `\x1b[32m${prompt}\x1b[0m\r\n${url}\r\n\x1b[1mCode: ${userCode}\x1b[0m\r\n`;

it("parses ANSI-colored Muse login output with PTY line endings", () => {
  expect(parseMuseDeviceCode(coloredChallenge)).toEqual({ url, userCode });
});

const setup = Effect.gen(function* () {
  const exit = yield* Deferred.make<number>();
  const stopped = yield* Deferred.make<void>();
  const refreshed = yield* Deferred.make<void>();
  const updates = yield* Queue.unbounded<ProviderAuthState>();
  let spawns = 0;
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      expect(command._tag).toBe("StandardCommand");
      if (command._tag === "StandardCommand") {
        expect(command.args).toEqual(["login"]);
        expect(command.options.env).toEqual(environment);
        expect(command.options.extendEnv).toBe(false);
      }
      spawns += 1;
      yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Deferred.await(exit).pipe(Effect.map(ChildProcessSpawner.ExitCode)),
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.fromIterable([challenge.slice(0, -6), `${challenge.slice(-6)}Waiting`]).pipe(
          Stream.map((chunk) => new TextEncoder().encode(chunk)),
        ),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const auth = yield* makeMuseAuth({
    instanceId: ProviderInstanceId.make("muse-test"),
    binaryPath: "/fixture/bin/muse",
    cwd: "/fixture",
    environment,
    authPath: environment.MUSE_AUTH_PATH,
    checkCanSignIn: Effect.succeed(true),
    timeoutMs: 1000,
    refresh: Deferred.succeed(refreshed, undefined),
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  const observation = yield* auth.subscribe(owner).pipe(
    Stream.runForEach((state) => Queue.offer(updates, state)),
    Effect.forkScoped,
  );
  const phase = (phase: ProviderAuthState["phase"]) =>
    Queue.take(updates).pipe(Effect.repeat({ until: (state) => state.phase === phase }));
  yield* phase("idle");
  const started = yield* auth.start(owner);
  expect(started.flowId).not.toBeNull();
  const waiting = yield* phase("waiting");
  expect(waiting.interaction).toMatchObject({ type: "deviceCode", url, userCode });
  return {
    auth,
    observation,
    phase,
    exit,
    stopped,
    refreshed,
    spawns: () => spawns,
    flowId: started.flowId!,
  };
});

it.layer(NodeServices.layer)("Muse sign-in", (it) => {
  it.effect("refreshes on success and clears the challenge", () =>
    Effect.gen(function* () {
      const run = yield* setup;
      yield* Deferred.succeed(run.exit, 0);
      expect(yield* run.phase("succeeded")).toMatchObject({
        interaction: null,
        authorizationUrl: null,
      });
      yield* Deferred.await(run.refreshed);
      yield* Deferred.await(run.stopped);
    }),
  );

  it.effect("cancels the process explicitly", () =>
    Effect.gen(function* () {
      const run = yield* setup;
      expect(yield* run.auth.cancel(owner, run.flowId)).toMatchObject({
        phase: "cancelled",
        interaction: null,
        authorizationUrl: null,
      });
      yield* Deferred.await(run.stopped);
      expect(yield* Deferred.isDone(run.refreshed)).toBe(false);
    }),
  );

  it.effect("closing the initiating view stops the process", () =>
    Effect.gen(function* () {
      const run = yield* setup;
      yield* Fiber.interrupt(run.observation);
      yield* Deferred.await(run.stopped);
      const state = yield* run.auth.subscribe(owner).pipe(Stream.runHead);
      expect(state).toMatchObject({
        value: { phase: "cancelled", interaction: null, authorizationUrl: null },
      });
    }),
  );

  it.effect("times out and clears the challenge without refreshing", () =>
    Effect.gen(function* () {
      const run = yield* setup;
      yield* TestClock.adjust("1 second");
      expect(yield* run.phase("failed")).toMatchObject({
        message: "Muse sign-in timed out.",
        interaction: null,
        authorizationUrl: null,
      });
      yield* Deferred.await(run.stopped);
      expect(yield* Deferred.isDone(run.refreshed)).toBe(false);
    }),
  );

  it.effect("gives one plain sentence when the process fails", () =>
    Effect.gen(function* () {
      const run = yield* setup;
      yield* Deferred.succeed(run.exit, 3);
      expect(yield* run.phase("failed")).toMatchObject({
        message: "Muse could not finish signing in.",
        interaction: null,
        authorizationUrl: null,
      });
      expect(yield* Deferred.isDone(run.refreshed)).toBe(false);
    }),
  );

  it.effect("does not start a second process or disclose its code to another session", () =>
    Effect.gen(function* () {
      const run = yield* setup;
      expect((yield* run.auth.start(owner)).flowId).toBe(run.flowId);
      const another = yield* Deferred.make<ProviderAuthState>();
      yield* run.auth.subscribe("another").pipe(
        Stream.runForEach((state) => Deferred.succeed(another, state)),
        Effect.forkScoped,
      );
      expect(yield* Deferred.await(another)).toMatchObject({
        flowId: null,
        authorizationUrl: null,
        interaction: null,
      });
      expect((yield* Effect.flip(run.auth.start("another"))).detail).toBe(
        "Provider setup is already in progress.",
      );
      expect(run.spawns()).toBe(1);
    }),
  );
});

// Bridge the fixture process to a real PTY without a native test dependency.
const ptyBridge = `
import errno, os, pty, select, signal, sys

def interrupt(*_):
    raise SystemExit(1)

signal.signal(signal.SIGTERM, interrupt)
pid, terminal = pty.fork()
if pid == 0:
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)

try:
    while True:
        ready, _, _ = select.select([0, terminal], [], [])
        for fd in ready:
            try:
                chunk = os.read(fd, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                chunk = b""
            if not chunk:
                raise SystemExit(0)
            os.write(1 if fd == terminal else terminal, chunk)
finally:
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass
`;

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const setupProgram = Effect.fnUntraced(function* (
  mode: "challenge" | "progress" | "silent",
  usePty = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const binaryPath = path.join(directory, "fake-muse");
  const program = path.join(directory, "fake-muse.cjs");
  yield* fs.writeFileString(
    binaryPath,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(program)} "$@"\n`,
  );
  yield* fs.chmod(binaryPath, 0o755);
  yield* fs.writeFileString(
    program,
    `
      require("node:assert/strict").deepEqual(process.argv.slice(2), ["login"]);
      if (process.stdout.isTTY) {
        if (${JSON.stringify(mode)} === "challenge") process.stdout.write(${JSON.stringify(coloredChallenge.replaceAll("\r\n", "\n"))});
        if (${JSON.stringify(mode)} === "progress") {
          console.log("Complete this step to continue.");
          process.stdin.once("data", () => process.stdout.write(${JSON.stringify(coloredChallenge.replaceAll("\r\n", "\n"))}));
        }
      }
      process.stdin.resume();
    `,
  );
  const spawned = yield* Deferred.make<void>();
  const printed = yield* Deferred.make<void>();
  const stopped = yield* Deferred.make<void>();
  const pty = PtyAdapter.PtyAdapter.of({
    spawn: (input) =>
      Effect.sync(() => {
        const child = NodeChildProcess.spawn(
          "python3",
          ["-I", "-c", ptyBridge, input.shell, ...(input.args ?? [])],
          {
            cwd: input.cwd,
            env: { ...input.env, PATH: process.env.PATH },
            stdio: ["pipe", "pipe", "ignore"],
          },
        );
        child.stdout.setEncoding("utf8");
        child.once("spawn", () => Deferred.doneUnsafe(spawned, Effect.void));
        child.once("close", () => Deferred.doneUnsafe(stopped, Effect.void));
        return {
          pid: child.pid!,
          write: (data) => {
            child.stdin.write(data);
          },
          resize: () => {},
          kill: () => {
            child.kill();
          },
          onData: (callback) => {
            const onChunk = (chunk: string) => {
              Deferred.doneUnsafe(printed, Effect.void);
              callback(chunk);
            };
            child.stdout.on("data", onChunk);
            return () => {
              child.stdout.off("data", onChunk);
            };
          },
          onExit: (callback) => {
            const onClose = (code: number | null) =>
              callback({ exitCode: code ?? 1, signal: null });
            child.once("close", onClose);
            return () => {
              child.off("close", onClose);
            };
          },
        };
      }),
  });
  const makeAuth = makeMuseAuth({
    instanceId: ProviderInstanceId.make("muse-program-test"),
    binaryPath,
    cwd: directory,
    environment: { HOME: directory, PATH: "/usr/bin:/bin" },
    authPath: path.join(directory, "fixture-account"),
    checkCanSignIn: Effect.succeed(true),
    refresh: Effect.void,
  });
  const auth = yield* usePty
    ? makeAuth.pipe(Effect.provideService(PtyAdapter.PtyAdapter, pty))
    : makeAuth;
  const updates = yield* Queue.unbounded<ProviderAuthState>();
  yield* auth.subscribe(owner).pipe(
    Stream.runForEach((state) => Queue.offer(updates, state)),
    Effect.forkScoped,
  );
  yield* Queue.take(updates);
  const flow = yield* auth.start(owner);
  const waitFor = (matches: (state: ProviderAuthState) => boolean) =>
    Queue.take(updates).pipe(Effect.repeat({ until: matches }));
  return { auth, flow, waitFor, spawned, printed, stopped };
});

it.layer(NodeServices.layer)("Muse login program", (it) => {
  const platform = HostProcess.Platform.defaultValue();
  const unix = platform === "darwin" || platform === "linux";
  const canUsePty =
    unix && NodeChildProcess.spawnSync("python3", ["-I", "-c", "import pty"]).status === 0;

  it.effect.skipIf(!canUsePty)(
    "gets the device code from a program that only prints to a PTY",
    () =>
      Effect.gen(function* () {
        const run = yield* setupProgram("challenge");
        const waiting = yield* run.waitFor(
          (state) => state.phase === "waiting" || state.phase === "failed",
        );
        expect(waiting.interaction).toMatchObject({ type: "deviceCode", url, userCode });
        yield* run.auth.cancel(owner, run.flow.flowId!);
        yield* Deferred.await(run.stopped);
      }),
  );

  it.effect.skipIf(!canUsePty)("opens the terminal after 8 seconds of output without a code", () =>
    Effect.gen(function* () {
      const run = yield* setupProgram("progress");
      yield* Deferred.await(run.printed);
      yield* TestClock.adjust("7 seconds");
      expect(yield* run.auth.subscribe(owner).pipe(Stream.runHead)).toMatchObject({
        value: { phase: "starting", interaction: null },
      });
      yield* TestClock.adjust("1 second");
      const fallback = yield* run.waitFor(
        (state) => state.phase === "waiting" || state.phase === "failed",
      );
      expect(fallback.interaction).toMatchObject({
        type: "terminal",
        output: expect.stringContaining("Complete this step"),
      });
      yield* run.auth.respond!(owner, {
        instanceId: fallback.instanceId,
        flowId: fallback.flowId!,
        interactionId: fallback.interaction!.id,
        response: { type: "terminal", data: "next\r" },
      });
      const challenge = yield* run.waitFor((state) => state.interaction?.type === "deviceCode");
      expect(challenge.interaction).toMatchObject({ type: "deviceCode", url, userCode });
      yield* run.auth.cancel(owner, run.flow.flowId!);
      yield* Deferred.await(run.stopped);
    }),
  );

  it.effect.skipIf(!canUsePty)("fails a silent PTY after 20 seconds", () =>
    Effect.gen(function* () {
      const run = yield* setupProgram("silent");
      yield* Deferred.await(run.spawned);
      yield* TestClock.adjust("19 seconds");
      expect(yield* run.auth.subscribe(owner).pipe(Stream.runHead)).toMatchObject({
        value: { phase: "starting", interaction: null },
      });
      yield* TestClock.adjust("1 second");
      const failed = yield* run.waitFor((state) => state.phase === "failed");
      expect(failed.message).toBe("Muse did not show a sign-in code. Start sign-in again.");
      yield* Deferred.await(run.stopped);
    }),
  );

  it.effect.skipIf(!unix)("also fails a silent login using pipes after 20 seconds", () =>
    Effect.gen(function* () {
      const run = yield* setupProgram("silent", false);
      yield* TestClock.adjust("20 seconds");
      const failed = yield* run.waitFor((state) => state.phase === "failed");
      expect(failed.message).toBe("Muse did not show a sign-in code. Start sign-in again.");
    }),
  );
});
