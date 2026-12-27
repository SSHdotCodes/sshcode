import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpClient from "effect-acp/client";
import { vi } from "vite-plus/test";
import * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

describe("ACP raw process exit", () => {
  it.effect.each([true, false])(
    "distinguishes SIGKILL from ACP teardown (requested=%s)",
    (requested) =>
      Effect.gen(function* () {
        const exited = yield* Deferred.make<
          ChildProcessSpawner.ExitCode,
          PlatformError.PlatformError
        >();
        const stopped = yield* Deferred.make<boolean>();
        const stderr = yield* Queue.unbounded<Uint8Array>();
        const kill = Deferred.fail(
          exited,
          PlatformError.systemError({
            _tag: "Unknown",
            module: "ChildProcess",
            method: "exitCode",
            cause: new Error("Process interrupted due to receipt of signal: 'SIGKILL'"),
          }),
        ).pipe(Effect.asVoid);
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_999_999),
              exitCode: Deferred.await(exited),
              isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
              kill: () => kill,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.never,
              stderr: Stream.fromQueue(stderr),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        );
        yield* AcpSessionRuntime.make({
          spawn: { command: "fake-acp", args: [], shell: false },
          cwd: "/tmp",
          clientInfo: { name: "test", version: "0.0.0" },
          onStderr: () =>
            Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                detail: "Close the broken transport",
                cause: undefined,
              }),
            ),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) =>
              Effect.succeed({ command, args, unit: "t3code-acp-test.scope" }),
            stop: (_, killed) => Deferred.succeed(stopped, killed === true).pipe(Effect.asVoid),
          }),
        );
        if (requested) yield* Queue.offer(stderr, new TextEncoder().encode("close"));
        else yield* kill;
        assert.equal(yield* Deferred.await(stopped), !requested);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const exitWhileOpen = (phase: "request" | "initialize") =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const proceed = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const terminated = yield* Deferred.make<EffectAcpErrors.AcpError>();
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(999_999_999),
            exitCode: Deferred.await(exited),
            isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach(() => Deferred.succeed(written, undefined)),
            stdout: Stream.fromQueue(stdout),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      if (phase === "initialize") {
        // The RPC client's scope closes with the process. Make its interrupt
        // arrive after the exit observer, before a typed RPC error can win.
        const layer = AcpClient.layerChildProcess;
        const spy = vi.spyOn(AcpClient, "layerChildProcess").mockImplementation((child, options) =>
          Layer.effect(
            AcpClient.AcpClient,
            Effect.map(AcpClient.AcpClient, (client) => ({
              ...client,
              agent: {
                ...client.agent,
                initialize: () =>
                  Deferred.succeed(written, undefined).pipe(
                    Effect.andThen(Deferred.await(proceed)),
                    Effect.andThen(Effect.interrupt),
                  ),
              },
            })),
          ).pipe(Layer.provide(layer(child, options))),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
      }
      const runtime = yield* AcpSessionRuntime.make({
        spawn: { command: "fake-acp", args: [], shell: false },
        cwd: "/tmp",
        clientInfo: { name: "test", version: "0.0.0" },
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const watching = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      yield* runtime.forkInRuntime(
        Deferred.succeed(watching, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(stopped, undefined)),
        ),
      );
      yield* Deferred.await(watching);
      const request =
        phase === "initialize"
          ? Effect.asVoid(runtime.initialize())
          : Effect.asVoid(runtime.request("test/pending", {}));
      const pending = yield* request.pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(written);
      yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(19));
      // The exit observer is independent of stdout EOF and Linux containment.
      yield* TestClock.adjust("2 seconds");
      assert.isTrue(yield* Deferred.isDone(terminated), "raw exit must terminate the transport");
      const error = yield* Deferred.await(terminated);
      assert.equal(error._tag, "AcpProcessExitedError");
      if (error._tag === "AcpProcessExitedError") assert.equal(error.code, 19);
      yield* Deferred.succeed(proceed, undefined);
      yield* TestClock.adjust("1 second");
      assert.isDefined(pending.pollUnsafe(), "pending requests must fail on raw exit");
      assert.isTrue(yield* Deferred.isDone(stopped), "raw exit must stop extension workers");
      const response = yield* Fiber.join(pending);
      assert.equal(response._tag, "Failure");
      if (response._tag === "Failure") assert.equal(response.failure._tag, "AcpProcessExitedError");
      const event = yield* runtime.getEvents().pipe(Stream.runHead);
      assert.isTrue(Option.isSome(event) && event.value._tag === "ConnectionTerminated");
      const later = yield* runtime.request("test/later", {}).pipe(Effect.result);
      assert.equal(later._tag, "Failure");
      if (later._tag === "Failure") assert.equal(later.failure._tag, "AcpProcessExitedError");
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        wrap: ({ command, args }) => Effect.succeed({ command, args }),
      }),
      Effect.provide(NodeServices.layer),
    );

  it.effect("terminates on macOS when a descendant holds stdout open", () =>
    exitWhileOpen("request"),
  );
  it.effect("keeps a startup exit when RPC teardown interrupts initialize", () =>
    exitWhileOpen("initialize"),
  );
});

type WireMessage = {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: any;
};

/** Plays the agent program in the test: `onMessage` gets each line the runtime writes. */
const makeScriptedRuntime = Effect.fnUntraced(function* (
  onMessage: (
    message: WireMessage,
    send: (...messages: ReadonlyArray<unknown>) => void,
    exit: (code: number, stderr?: string) => void,
  ) => void,
  options: Partial<AcpSessionRuntime.AcpSessionRuntimeOptions> = {},
) {
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const stdout = yield* Queue.unbounded<Uint8Array>();
  const stderrText = yield* Deferred.make<string>();
  const decoder = new TextDecoder();
  let pending = "";
  const received: Array<WireMessage> = [];
  // All messages of one call arrive in one piece, as a program that writes them at once sends them.
  const send = (...messages: ReadonlyArray<unknown>) => {
    Queue.offerUnsafe(
      stdout,
      new TextEncoder().encode(
        messages
          .map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...(message as object) })}\n`)
          .join(""),
      ),
    );
  };
  const exit = (code: number, stderr = "") => {
    Deferred.doneUnsafe(stderrText, Effect.succeed(stderr));
    Deferred.doneUnsafe(exited, Effect.succeed(ChildProcessSpawner.ExitCode(code)));
  };
  const spawner = ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(999_999_999),
        exitCode: Deferred.await(exited),
        isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
        kill: () => Effect.sync(() => exit(137)),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.sync(() => {
            pending += decoder.decode(chunk, { stream: true });
            const lines = pending.split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
              if (line.trim().length === 0) continue;
              const message = JSON.parse(line) as WireMessage;
              received.push(message);
              onMessage(message, send, exit);
            }
          }),
        ),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.fromEffect(Deferred.await(stderrText)).pipe(
          Stream.map((text) => new TextEncoder().encode(text)),
        ),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );
  const runtime = yield* AcpSessionRuntime.make({
    spawn: { command: "fake-acp", args: [], shell: false },
    cwd: "/tmp",
    clientInfo: { name: "test", version: "0.0.0" },
    ...options,
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  return { runtime, received, send };
});

const onDarwinWithoutScope = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(AgentScope, {
      ...AgentScope.defaultValue(),
      wrap: ({ command, args }) => Effect.succeed({ command, args }),
    }),
    Effect.provide(NodeServices.layer),
  );

it.effect.each([true, false])("keeps the private Linux lease as a fallback (shared=%s)", (shared) =>
  Effect.gen(function* () {
    const cleanup: Array<string> = [];
    let leased = false;
    const create = () => {
      leased = true;
      return {
        path: "/sys/fs/cgroup/fake-lease",
        relativePath: "/fake-lease",
        contains: () => true,
        exists: () => leased,
        populated: () => false,
        kill: () => cleanup.push("private"),
        remove: () => {
          leased = false;
        },
      };
    };
    yield* makeScriptedRuntime(() => {}, {
      spawn: { command: "/fake-acp", args: [], shell: false },
      ownDescendantProcessGroups: true,
      processGroupPlatform: "linux",
      linuxCgroupController: { create },
      posixProcessTreeController: {
        childPidsOf: () => [],
        childrenOf: () => [],
        identity: (pid) => ({
          pid,
          ppid: 2,
          pgid: pid,
          sid: pid,
          executable: "fake-acp",
          startTime: "1",
        }),
        snapshot: () => [],
        signalProcess: () => assert.fail("Unexpected signal"),
      },
    }).pipe(
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        sharesAgentMemory: Effect.succeed(shared),
        wrap: ({ command, args }) =>
          Effect.succeed({ command, args, unit: "t3code-acp-test.scope" }),
        stop: (unit) =>
          Effect.sync(() => {
            cleanup.push(unit);
          }),
      }),
      Effect.scoped,
    );
    assert.deepStrictEqual(cleanup, [shared ? "t3code-acp-test.scope" : "private"]);
    assert.isFalse(leased);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([true, false])(
  "a requested stop ends when the agent's scope is empty (emptied=%s)",
  (emptied) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      let alive = true;
      const { runtime } = yield* makeScriptedRuntime(() => {}, {
        spawn: { command: "/fake-acp", args: [], shell: false },
        ownDetachedProcessGroup: true,
        ownDescendantProcessGroups: true,
        processGroupPlatform: "linux",
        processGroupTerminationGrace: 0,
        linuxCgroupController: { create: () => assert.fail("Unexpected private cgroup") },
        // The tree shows nothing: the detached child was too quick for it.
        posixProcessTreeController: {
          childPidsOf: () => [],
          childrenOf: () => [],
          identity: (pid) =>
            alive
              ? {
                  pid,
                  ppid: 2,
                  pgid: pid,
                  sid: pid,
                  executable: "fake-acp",
                  startTime: "1",
                }
              : undefined,
          snapshot: () => [],
          signalProcess: () => {
            alive = false;
            return true;
          },
        },
      }).pipe(
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          sharesAgentMemory: Effect.succeed(true),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "t3code-acp-test.scope" }),
          end: (unit) =>
            Effect.yieldNow.pipe(
              Effect.andThen(
                Effect.sync(() => {
                  order.push(`emptied ${unit}`);
                  return emptied;
                }),
              ),
            ),
        }),
      );
      const stopped = yield* runtime.terminateProcessGroup!.pipe(Effect.exit);
      order.push("stopped");
      assert.deepStrictEqual(order, ["emptied t3code-acp-test.scope", "stopped"]);
      assert.equal(stopped._tag, emptied ? "Success" : "Failure");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an idle agent's close leaves its scope to the programs that go on", () =>
  Effect.gen(function* () {
    const signals: Array<unknown> = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      signals.push([pid, signal]);
      return true;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => kill.mockRestore()));
    const { runtime } = yield* makeScriptedRuntime(() => {}, {
      spawn: { command: "/fake-acp", args: [], shell: false },
      ownDetachedProcessGroup: true,
      ownDescendantProcessGroups: true,
      processGroupPlatform: "linux",
      processGroupTerminationGrace: 0,
      linuxCgroupController: { create: () => assert.fail("Unexpected private cgroup") },
      posixProcessTreeController: {
        childPidsOf: () => [],
        childrenOf: () => [],
        identity: (pid) => ({
          pid,
          ppid: 2,
          pgid: pid,
          sid: pid,
          executable: "fake-acp",
          startTime: "1",
        }),
        snapshot: () => [],
        signalProcess: () => assert.fail("Unexpected signal"),
      },
    }).pipe(
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        sharesAgentMemory: Effect.succeed(true),
        wrap: ({ command, args }) =>
          Effect.succeed({ command, args, unit: "t3code-acp-test.scope" }),
        goesOn: (unit) => Effect.succeed(unit === "t3code-acp-test.scope"),
        end: () => Effect.sync(() => assert.fail("Unexpected end of the scope")),
      }),
    );
    assert.equal(runtime.scopeUnit, "t3code-acp-test.scope");
    yield* runtime.terminateProcessGroup!;
    assert.deepStrictEqual(signals, [
      [-999_999_999, "SIGTERM"],
      [-999_999_999, "SIGKILL"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("ACP saved session", () => {
  it.effect.each([
    ["session/load", "load"],
    ["session/resume", "resume"],
  ] as const)("says what the agent printed when it stops during %s", ([method, resumeMethod]) =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const stopped = yield* Deferred.make<void>();
        const { runtime } = yield* makeScriptedRuntime(
          (message, send, exit) => {
            if (message.method === "initialize")
              send({
                id: message.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                },
              });
            if (message.method === method) {
              exit(3, "The saved chat file is damaged\n");
              Deferred.doneUnsafe(stopped, Effect.void);
            }
          },
          { resumeSessionId: "saved", resumeMethod },
        );
        const starting = yield* runtime.start().pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(stopped);
        yield* TestClock.adjust("2 seconds");
        const error = yield* Fiber.join(starting);
        if (error._tag !== "AcpTransportError") return assert.fail(error._tag);
        assert.equal(error.method, method);
        assert.equal(
          (error.cause as Error).message,
          "ACP process exited with code 3\nThe saved chat file is damaged",
        );
      }),
    ),
  );
});

describe("ACP session mode", () => {
  const configOptions = (model: string, mode: string) => [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: ["small", "large"].map((value) => ({ value, name: value })),
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: mode,
      options: ["ask", "auto"].map((value) => ({ value, name: value })),
    },
  ];
  const makeModeAgent = () => {
    let model = "small";
    let mode = "ask";
    return makeScriptedRuntime((message, send) => {
      switch (message.method) {
        case "initialize":
          return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        case "session/new":
          return send({
            id: message.id,
            result: { sessionId: "one", configOptions: configOptions(model, mode) },
          });
        case "session/set_config_option":
          if (message.params.configId === "model") {
            model = message.params.value;
            // A new model starts in the agent's own first mode.
            mode = "ask";
          } else {
            mode = message.params.value;
          }
          return send({ id: message.id, result: { configOptions: configOptions(model, mode) } });
        case "_test/own-mode":
          mode = message.params.mode;
          return send(
            {
              method: "session/update",
              params: {
                sessionId: "one",
                update: { sessionUpdate: "current_mode_update", currentModeId: mode },
              },
            },
            { id: message.id, result: {} },
          );
      }
    });
  };
  const sentModes = (received: ReadonlyArray<WireMessage>) =>
    received.flatMap((message) =>
      message.method === "session/set_config_option" && message.params.configId === "mode"
        ? [message.params.value]
        : [],
    );

  it.effect("asks for the mode again after a model change put the agent into another one", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime, received } = yield* makeModeAgent();
        yield* runtime.start();
        yield* runtime.setMode("auto");
        yield* runtime.setModel("large");
        assert.equal((yield* runtime.getModeState)?.currentModeId, "ask");
        yield* runtime.setMode("auto");
        assert.deepEqual(sentModes(received), ["auto", "auto"]);
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
      }),
    ),
  );

  it.effect.each(["session/new", "session/resume", "session/fork"] as const)(
    "asks for the mode the agent left right after it answered %s on a running process",
    (method) =>
      onDarwinWithoutScope(
        Effect.gen(function* () {
          let opened = false;
          const { runtime, received } = yield* makeScriptedRuntime((message, send) => {
            if (message.method === "initialize")
              return send({
                id: message.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } },
                },
              });
            if (message.method === "session/new" && !opened) {
              opened = true;
              return send({ id: message.id, result: { sessionId: "one" } });
            }
            if (message.method === method)
              return send(
                {
                  id: message.id,
                  result: { sessionId: "two", configOptions: configOptions("small", "ask") },
                },
                {
                  method: "session/update",
                  params: {
                    sessionId: "two",
                    update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                  },
                },
              );
            if (message.method === "session/set_config_option")
              return send({
                id: message.id,
                result: { configOptions: configOptions("small", message.params.value) },
              });
          });
          yield* runtime.start();
          yield* method === "session/new"
            ? runtime.createSession()
            : method === "session/resume"
              ? runtime.resumeSession("two")
              : runtime.forkSession("one");
          assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
          yield* runtime.setMode("ask");
          assert.deepEqual(sentModes(received), ["ask"]);
        }),
      ),
  );

  it.effect("believes the answer about a saved chat's mode, not an older one in its history", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime, received } = yield* makeScriptedRuntime(
          (message, send) => {
            if (message.method === "initialize")
              return send({
                id: message.id,
                result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
              });
            if (message.method === "session/load")
              return send(
                {
                  method: "session/update",
                  params: {
                    sessionId: "saved",
                    update: { sessionUpdate: "current_mode_update", currentModeId: "ask" },
                  },
                },
                { id: message.id, result: { configOptions: configOptions("small", "auto") } },
              );
            if (message.method === "session/set_config_option")
              return send({
                id: message.id,
                result: { configOptions: configOptions("small", message.params.value) },
              });
          },
          { resumeSessionId: "saved" },
        );
        yield* runtime.start();
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
        yield* runtime.setMode("ask");
        assert.deepEqual(sentModes(received), ["ask"]);
      }),
    ),
  );

  it.effect("asks for the mode again after the agent left it by itself", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime, received } = yield* makeModeAgent();
        yield* runtime.start();
        yield* runtime.setMode("auto");
        yield* runtime.request("_test/own-mode", { mode: "ask" });
        yield* runtime.drainEvents.pipe(Effect.forkChild);
        assert.equal((yield* runtime.getModeState)?.currentModeId, "ask");
        yield* runtime.setMode("auto");
        assert.deepEqual(sentModes(received), ["auto", "auto"]);
      }),
    ),
  );

  it.effect("keeps a mode change sent right after the session/load answer on startup", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime, received } = yield* makeScriptedRuntime(
          (message, send) => {
            if (message.method === "initialize")
              return send({
                id: message.id,
                result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
              });
            if (message.method === "session/load")
              return send(
                { id: message.id, result: { configOptions: configOptions("small", "ask") } },
                {
                  method: "session/update",
                  params: {
                    sessionId: "saved",
                    update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                  },
                },
              );
            if (message.method === "session/set_config_option")
              return send({
                id: message.id,
                result: { configOptions: configOptions("small", message.params.value) },
              });
          },
          { resumeSessionId: "saved" },
        );
        yield* runtime.start();
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
        yield* runtime.setMode("ask");
        assert.deepEqual(sentModes(received), ["ask"]);
      }),
    ),
  );

  it.effect("believes session/load modes answer over an older replayed config_option_update", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime, received } = yield* makeScriptedRuntime(
          (message, send) => {
            if (message.method === "initialize")
              return send({
                id: message.id,
                result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
              });
            if (message.method === "session/load")
              return send(
                {
                  method: "session/update",
                  params: {
                    sessionId: "saved",
                    update: {
                      sessionUpdate: "config_option_update",
                      configOptions: configOptions("small", "ask"),
                    },
                  },
                },
                {
                  id: message.id,
                  result: {
                    modes: {
                      currentModeId: "auto",
                      availableModes: [
                        { id: "ask", name: "Ask" },
                        { id: "auto", name: "Auto" },
                      ],
                    },
                  },
                },
              );
            if (message.method === "session/set_config_option")
              return send({
                id: message.id,
                result: { configOptions: configOptions("small", message.params.value) },
              });
            if (message.method === "session/set_mode") return send({ id: message.id, result: {} });
          },
          { resumeSessionId: "saved" },
        );
        yield* runtime.start();
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
        yield* runtime.setMode("ask");
        assert.deepEqual(
          received.flatMap((message) =>
            message.method === "session/set_config_option" && message.params.configId === "mode"
              ? [message.params.value]
              : message.method === "session/set_mode"
                ? [message.params.modeId]
                : [],
          ),
          ["ask"],
        );
      }),
    ),
  );

  it.effect("believes the session/resume answer over an older mode update sent before it", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime, received } = yield* makeScriptedRuntime(
          (message, send) => {
            if (message.method === "initialize")
              return send({
                id: message.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { resume: {} } },
                },
              });
            if (message.method === "session/resume")
              return send(
                {
                  method: "session/update",
                  params: {
                    sessionId: "saved",
                    update: { sessionUpdate: "current_mode_update", currentModeId: "ask" },
                  },
                },
                { id: message.id, result: { configOptions: configOptions("small", "auto") } },
              );
            if (message.method === "session/set_config_option")
              return send({
                id: message.id,
                result: { configOptions: configOptions("small", message.params.value) },
              });
          },
          { resumeSessionId: "saved", resumeMethod: "resume" },
        );
        yield* runtime.start();
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
        yield* runtime.setMode("ask");
        assert.deepEqual(sentModes(received), ["ask"]);
      }),
    ),
  );

  it.effect("asks for the mode the agent left right after session/load on a running process", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime, received } = yield* makeScriptedRuntime((message, send) => {
          if (message.method === "initialize")
            return send({
              id: message.id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            });
          if (message.method === "session/new")
            return send({ id: message.id, result: { sessionId: "one" } });
          if (message.method === "session/load")
            return send(
              { id: message.id, result: { configOptions: configOptions("small", "ask") } },
              {
                method: "session/update",
                params: {
                  sessionId: "two",
                  update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                },
              },
            );
          if (message.method === "session/set_config_option")
            return send({
              id: message.id,
              result: { configOptions: configOptions("small", message.params.value) },
            });
        });
        yield* runtime.start();
        yield* runtime.loadSession("two");
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
        yield* runtime.setMode("ask");
        assert.deepEqual(sentModes(received), ["ask"]);
      }),
    ),
  );

  it.effect.each([
    ["auto", "ask"],
    ["ask", "auto"],
  ] as const)(
    "sends the picked mode when session modes (%s) and mode config option (%s) disagree",
    ([modesCurrent, optionCurrent]) =>
      onDarwinWithoutScope(
        Effect.gen(function* () {
          const { runtime, received } = yield* makeScriptedRuntime((message, send) => {
            if (message.method === "initialize")
              return send({
                id: message.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              });
            if (message.method === "session/new")
              return send({
                id: message.id,
                result: {
                  sessionId: "one",
                  modes: {
                    currentModeId: modesCurrent,
                    availableModes: [
                      { id: "ask", name: "Ask" },
                      { id: "auto", name: "Auto" },
                    ],
                  },
                  configOptions: configOptions("small", optionCurrent),
                },
              });
            if (message.method === "session/set_config_option")
              return send({
                id: message.id,
                result: { configOptions: configOptions("small", message.params.value) },
              });
          });
          yield* runtime.start();
          yield* runtime.setMode("ask");
          assert.deepEqual(sentModes(received), ["ask"]);
        }),
      ),
  );

  it.effect("sends a mode config option without category after current_mode_update moved it", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const uncategorized = (mode: string) => [
          {
            id: "mode",
            name: "Mode",
            type: "select" as const,
            currentValue: mode,
            options: ["ask", "auto"].map((value) => ({ value, name: value })),
          },
        ];
        const { runtime, received } = yield* makeScriptedRuntime((message, send) => {
          if (message.method === "initialize")
            return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          if (message.method === "session/new")
            return send({
              id: message.id,
              result: { sessionId: "one", configOptions: uncategorized("ask") },
            });
          if (message.method === "_test/own-mode")
            return send(
              {
                method: "session/update",
                params: {
                  sessionId: "one",
                  update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                },
              },
              { id: message.id, result: {} },
            );
          if (message.method === "session/set_config_option")
            return send({
              id: message.id,
              result: { configOptions: uncategorized(message.params.value) },
            });
        });
        yield* runtime.start();
        yield* runtime.request("_test/own-mode", {});
        yield* runtime.setConfigOption("mode", "ask");
        assert.deepEqual(sentModes(received), ["ask"]);
      }),
    ),
  );

  it.effect("keeps another opening session's mode update when two sessions open at once", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const pendingResumes: Array<WireMessage> = [];
        const { runtime, received } = yield* makeScriptedRuntime((message, send) => {
          if (message.method === "initialize")
            return send({
              id: message.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { resume: {} } },
              },
            });
          if (message.method === "session/new")
            return send({ id: message.id, result: { sessionId: "one" } });
          if (message.method === "session/resume") {
            pendingResumes.push(message);
            if (pendingResumes.length === 2) {
              const [first, second] = pendingResumes;
              send(
                { id: first!.id, result: { configOptions: configOptions("small", "ask") } },
                { id: second!.id, result: { configOptions: configOptions("small", "ask") } },
                {
                  method: "session/update",
                  params: {
                    sessionId: "three",
                    update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                  },
                },
              );
            }
            return;
          }
          if (message.method === "session/set_config_option")
            return send({
              id: message.id,
              result: { configOptions: configOptions("small", message.params.value) },
            });
        });
        yield* runtime.start();
        const openTwo = yield* runtime.resumeSession("two").pipe(Effect.forkChild);
        const openThree = yield* runtime.resumeSession("three").pipe(Effect.forkChild);
        yield* Fiber.join(openTwo);
        yield* Fiber.join(openThree);
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
        yield* runtime.setMode("ask");
        assert.deepEqual(sentModes(received), ["ask"]);
      }),
    ),
  );

  it.effect("applies a mode update once when reopening the active session", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime } = yield* makeScriptedRuntime((message, send) => {
          if (message.method === "initialize")
            return send({
              id: message.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { resume: {} } },
              },
            });
          if (message.method === "session/new")
            return send({
              id: message.id,
              result: { sessionId: "one", configOptions: configOptions("small", "ask") },
            });
          if (message.method === "session/resume")
            return send(
              { id: message.id, result: { configOptions: configOptions("small", "ask") } },
              {
                method: "session/update",
                params: {
                  sessionId: "one",
                  update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                },
              },
            );
        });
        const modeEvents: Array<string> = [];
        yield* runtime.getEvents().pipe(
          Stream.runForEach((event) => {
            if (event._tag === "EventStreamBarrier") {
              return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
            }
            if (event._tag === "ModeChanged") modeEvents.push(event.modeId);
            return Effect.void;
          }),
          Effect.forkScoped,
        );
        yield* runtime.start();
        yield* runtime.resumeSession("one");
        yield* runtime.drainEvents;
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
        assert.deepEqual(modeEvents, ["auto"]);
      }),
    ),
  );

  it.effect("keeps the mode the running chat reported while it could not be reopened", () =>
    onDarwinWithoutScope(
      Effect.gen(function* () {
        const { runtime } = yield* makeScriptedRuntime((message, send) => {
          if (message.method === "initialize")
            return send({
              id: message.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { resume: {} } },
              },
            });
          if (message.method === "session/new")
            return send({
              id: message.id,
              result: { sessionId: "one", configOptions: configOptions("small", "ask") },
            });
          if (message.method === "session/resume")
            return send(
              {
                method: "session/update",
                params: {
                  sessionId: "one",
                  update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                },
              },
              { id: message.id, error: { code: -32000, message: "open failed" } },
            );
        });
        yield* runtime.start();
        yield* Effect.flip(runtime.resumeSession("one"));
        assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
      }),
    ),
  );

  it.effect(
    "keeps a mode update from an earlier failed reopen when a second reopen also fails",
    () =>
      onDarwinWithoutScope(
        Effect.gen(function* () {
          let firstResumeId: number | string | undefined;
          const gotFirstResume = yield* Deferred.make<void>();
          const { runtime } = yield* makeScriptedRuntime((message, send) => {
            if (message.method === "initialize")
              return send({
                id: message.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { resume: {} } },
                },
              });
            if (message.method === "session/new")
              return send({
                id: message.id,
                result: { sessionId: "one", configOptions: configOptions("small", "ask") },
              });
            if (message.method === "session/resume") {
              if (firstResumeId === undefined) {
                firstResumeId = message.id;
                send({
                  method: "session/update",
                  params: {
                    sessionId: "one",
                    update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                  },
                });
                Deferred.doneUnsafe(gotFirstResume, Effect.void);
                return;
              }
              return send(
                { id: firstResumeId, error: { code: -32000, message: "first open failed" } },
                { id: message.id, error: { code: -32000, message: "second open failed" } },
              );
            }
          });
          yield* runtime.getEvents().pipe(
            Stream.runForEach((event) =>
              event._tag === "EventStreamBarrier"
                ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
          yield* runtime.start();
          const first = yield* runtime.resumeSession("one").pipe(Effect.forkChild);
          yield* Deferred.await(gotFirstResume);
          yield* runtime.drainEvents;
          const second = yield* runtime.resumeSession("one").pipe(Effect.forkChild);
          assert.equal((yield* Fiber.await(first))._tag, "Failure");
          assert.equal((yield* Fiber.await(second))._tag, "Failure");
          assert.equal((yield* runtime.getModeState)?.currentModeId, "auto");
        }),
      ),
  );

  it.effect.each(["failed", "timed-out", "interrupted"] as const)(
    "cleans buffered updates and counters after a %s session open",
    (outcome) =>
      onDarwinWithoutScope(
        Effect.gen(function* () {
          let resumeAttempt = 0;
          const gotFirstResume = yield* Deferred.make<void>();
          let heldForkId: number | string | undefined;
          const { runtime, send } = yield* makeScriptedRuntime((message, reply) => {
            if (message.method === "initialize")
              return reply({
                id: message.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } },
                },
              });
            if (message.method === "session/new")
              return reply({
                id: message.id,
                result: { sessionId: "one", configOptions: configOptions("small", "ask") },
              });
            if (message.method === "session/fork") {
              heldForkId = message.id;
              return;
            }
            if (message.method === "session/resume") {
              resumeAttempt += 1;
              if (resumeAttempt === 1) {
                reply({
                  method: "session/update",
                  params: {
                    sessionId: "two",
                    update: {
                      sessionUpdate: "available_commands_update",
                      availableCommands: [{ name: "stale", description: "from failed open" }],
                    },
                  },
                });
                if (outcome === "failed") {
                  reply({ id: message.id, error: { code: -32000, message: "open failed" } });
                }
                Deferred.doneUnsafe(gotFirstResume, Effect.void);
                return;
              }
              return reply({
                id: message.id,
                result: { configOptions: configOptions("small", "ask") },
              });
            }
          });
          const commands: Array<string> = [];
          yield* runtime.getEvents().pipe(
            Stream.runForEach((event) => {
              if (event._tag === "EventStreamBarrier") {
                return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
              }
              if (event._tag === "AvailableCommandsUpdated") {
                commands.push(...event.availableCommands.map((command) => command.name));
              }
              return Effect.void;
            }),
            Effect.forkScoped,
          );
          yield* runtime.start();
          // Keep a second open in flight so per-target cleanup is also exercised.
          const concurrentFork = yield* runtime.forkSession("one").pipe(Effect.forkChild);
          const firstOpen = yield* runtime.resumeSession("two").pipe(Effect.forkChild);
          yield* Deferred.await(gotFirstResume);
          if (outcome === "timed-out") {
            yield* TestClock.adjust("95 seconds");
          } else if (outcome === "interrupted") {
            // Wait until the stale notification from the first open has been read and buffered.
            yield* runtime.drainEvents;
            yield* Fiber.interrupt(firstOpen);
          }
          const exit = yield* Fiber.await(firstOpen);
          assert.equal(exit._tag, "Failure");
          // Retry the same session while the other open is still in flight: stale update must be gone.
          yield* runtime.resumeSession("two");
          send({
            id: heldForkId,
            result: { sessionId: "three", configOptions: configOptions("small", "ask") },
          });
          yield* Fiber.join(concurrentFork);
          yield* runtime.drainEvents;
          assert.deepEqual(commands, []);
        }),
      ),
  );
});
