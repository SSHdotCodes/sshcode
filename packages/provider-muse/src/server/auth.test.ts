import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
