import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { toolGroupAction } from "@t3tools/client-runtime/work-log/presentation";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type ModelSelection,
  EnvironmentId,
  type ProviderInstanceEnvironment,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ServerSettings from "../../serverSettings.ts";
import type {
  AcpRegistryAvailableCommands,
  AcpRegistryLiveConfiguration,
} from "@t3tools/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { BUILT_IN_PROVIDER_ADAPTER_DRIVER_KINDS_V2 } from "../builtInProviderAdapterDrivers.ts";
import { AcpRegistryAdapterV2Driver } from "@t3tools/provider-acp-registry/server";
import {
  ACP_REGISTRY_PROVIDER,
  makeAcpRegistryAdapterV2,
  acpRegistryPromptFailure,
  acpRegistryProbeResult,
} from "@t3tools/provider-acp-registry/testing";
import { acpMockAgentPath } from "../../testUtils/acpMockAgent.ts";

const registryUrl = "https://registry.test/registry.json";
const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const decodeAcpRegistryAdapterSettings = Schema.decodeUnknownEffect(
  AcpRegistryAdapterV2Driver.configSchema,
);

const layerHost = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));

const layerRegistry = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          version: "1.0.0",
          agents: [
            {
              id: "fixture-agent",
              name: "Fixture Agent",
              version: "1.0.0",
              description: "ACP V2 adapter fixture",
              distribution: {
                binary: {
                  "darwin-aarch64": {
                    archive: "https://registry.test/unused",
                    cmd: "fixture-agent",
                    args: [],
                  },
                  "linux-x86_64": {
                    archive: "https://registry.test/unused",
                    cmd: "fixture-agent",
                    args: [],
                  },
                },
              },
            },
          ],
        }),
      ),
    ),
  ),
);

// Adapters given an explicit runtime never resolve through the catalog.
const layerInjectedRuntimeCatalog = Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
  resolve: () => Effect.die("the runtime is injected"),
});

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
  layerRegistry,
  ServerSettings.layerTest(),
);

const startDevinStopFixture = Effect.fnUntraced(function* (cwd: string, cancelFifo?: string) {
  const mockAgentPath = yield* (yield* Path.Path).fromFileUrl(
    new URL("../testkit/fixtures/devin_client_terminals/agent.mjs", import.meta.url),
  );
  const instanceId = ProviderInstanceId.make("acpRegistry_devin");
  const threadId = ThreadId.make("devin-stop");
  const adapter = yield* makeAcpRegistryAdapterV2({
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings: yield* decodeAcpRegistryAdapterSettings({ agentId: "devin" }),
    environment: {},
  }).pipe(
    Effect.provide(
      Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
        resolve: () =>
          Effect.succeed({
            distribution: "local" as const,
            spawn: {
              command: process.execPath,
              args: cancelFifo ? [mockAgentPath, cancelFifo] : [mockAgentPath],
            },
          }),
      }),
    ),
  );
  const modelSelection = { instanceId, model: "default" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("devin-stop"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  yield* runtime.startTurn(
    makeTurnInput({
      threadId,
      providerThread,
      instanceId,
      runtimePolicy,
      now: yield* DateTime.now,
    }),
  );
  const turn = Option.getOrThrow(
    yield* runtime.events.pipe(
      Stream.filter((event) => event.type === "provider_turn.updated"),
      Stream.runHead,
    ),
  );
  return { runtime, providerThread, providerTurnId: turn.providerTurn.id };
});

const startHermesReplay = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  settings: { readonly agentId?: string; readonly commandPath?: string },
  messageText?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const script = yield* (yield* Path.Path).fromFileUrl(
    new URL("../testkit/fixtures/hermes_acp/agent.mjs", import.meta.url),
  );
  const adapter = yield* makeAcpRegistryAdapterV2({
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings: yield* decodeAcpRegistryAdapterSettings({ source: "local", ...settings }),
    environment: {},
  }).pipe(
    Effect.provide(
      Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
        resolve: () =>
          Effect.succeed({
            distribution: "local" as const,
            spawn: { command: process.execPath, args: [script] },
          }),
      }),
    ),
  );
  const threadId = ThreadId.make("hermes-replay");
  const modelSelection = { instanceId, model: "default" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("hermes-replay"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  yield* runtime.startTurn(
    makeTurnInput({
      threadId,
      providerThread,
      instanceId,
      runtimePolicy,
      now: yield* DateTime.now,
      ...(messageText === undefined ? {} : { messageText }),
    }),
  );
  const turn = Option.getOrThrow(
    yield* runtime.events.pipe(
      Stream.filter((event) => event.type === "provider_turn.updated"),
      Stream.runHead,
    ),
  );
  return { runtime, providerThread, providerTurnId: turn.providerTurn.id };
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

describe("AcpRegistryAdapterV2", () => {
  it.effect.each([
    { id: "acpRegistry_hermes_open", settings: { commandPath: "/opt/bin/hermes" }, hermes: true },
    { id: "custom-hermes", settings: { agentId: "hermes" }, hermes: true },
    {
      id: "other-agent",
      settings: { agentId: "fixture-agent", commandPath: "/opt/bin/hermes" },
      hermes: false,
    },
  ])("replays the Hermes ACP timeline for $id", ({ id, settings, hermes }) =>
    Effect.gen(function* () {
      const { runtime } = yield* startHermesReplay(ProviderInstanceId.make(id), settings);
      const events = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? runtime.respondToRuntimeRequest({
                requestId: event.runtimeRequest.id,
                decision: event.runtimeRequest.kind === "command" ? "acceptForSession" : "accept",
              })
            : Effect.void,
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const items = new Map(
        events.flatMap((event) =>
          event.type === "turn_item.updated" ? [[event.turnItem.id, event.turnItem] as const] : [],
        ),
      );
      const item = (nativeId: string) =>
        [...items.values()].find((item) => item.nativeItemRef?.nativeId === nativeId);
      const command = item("call-terminal");
      const edit = item("call-edit");
      const read = item("call-read");
      const answer = [...items.values()].find((item) => item.type === "assistant_message");
      if (hermes) {
        assert.include(command ?? {}, {
          type: "command_execution",
          title: null,
          input: "printf 'ready\\n'",
          output: "ready",
          exitCode: 0,
          status: "completed",
        });
        assert.include(item("call-terminal-failed") ?? {}, {
          type: "command_execution",
          output: "ls: missing.txt: No such file or directory",
          exitCode: 1,
          status: "failed",
        });
        const commandStarted = events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.nativeItemRef?.nativeId === "call-terminal" &&
            event.turnItem.status === "pending",
        );
        assert.exists(commandStarted);
        if (
          commandStarted?.type === "turn_item.updated" &&
          commandStarted.turnItem.type === "command_execution"
        ) {
          assert.equal(commandStarted.turnItem.input, "printf 'ready\\n'");
          assert.isUndefined(commandStarted.turnItem.output);
        }
        assert.equal(edit?.type, "file_change");
        if (edit?.type === "file_change") {
          assert.deepEqual(edit.changes, [{ operation: "modify", path: "notes.txt" }]);
          assert.include(edit.diffStr ?? "", "-draft\n+ready");
        }
        assert.include(read ?? {}, {
          type: "dynamic_tool",
          toolName: "Read",
          output: "draft",
        });
        assert.deepEqual(read?.type === "dynamic_tool" ? read.input : null, {
          file_path: "notes.txt",
        });
        assert.equal(answer?.text, "Updated and verified `notes.txt`.\n\nThe check passed.");
        assert.isFalse(
          [...items.values()].some(
            (item) =>
              item.type === "dynamic_tool" &&
              /^(?:edit-approval-|perm-check-|call-todo)/u.test(item.nativeItemRef?.nativeId ?? ""),
          ),
        );
        const approvals = [...items.values()].filter((item) => item.type === "approval_request");
        assert.deepEqual(
          approvals.map((item) => item.requestKind),
          ["file-change", "command"],
        );
        assert.equal(approvals[0]?.prompt, "Approve edit: notes.txt");
        assert.deepEqual(
          approvals[0]?.options?.map((option) => option.decision),
          ["cancel", "decline", "accept"],
        );
        assert.include(
          approvals[1]?.options?.map((option) => option.decision) ?? [],
          "acceptForSession",
        );
      } else {
        assert.equal(
          command?.type === "command_execution" ? command.exitCode : undefined,
          undefined,
        );
        assert.include(edit?.type === "file_change" ? (edit.diffStr ?? "") : "", "patch completed");
        assert.isArray(read?.type === "dynamic_tool" ? read.output : undefined);
        assert.match(answer?.text ?? "", /^\n\n/u);
        assert.isTrue(
          [...items.values()].some(
            (item) =>
              item.type === "dynamic_tool" && item.nativeItemRef?.nativeId === "edit-approval-1",
          ),
        );
      }
      assert.isTrue(
        [...items.values()].some(
          (item) => item.type === "reasoning" && item.text === "Read and verify the edit.",
        ),
      );
      assert.isTrue(
        [...items.values()].some(
          (item) =>
            item.type === "todo_list" &&
            item.steps.some(
              (step) => step.text === "Verify the edit" && step.status === "completed",
            ),
        ),
      );
      assert.include(events.at(-1) ?? {}, { type: "turn.terminal", status: "completed" });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("classifies Hermes reads, searches, web fetches and non-shell tools", () =>
    Effect.gen(function* () {
      const { runtime } = yield* startHermesReplay(
        ProviderInstanceId.make("hermes-test"),
        { agentId: "hermes" },
        "fixture:tool-kinds",
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const items = new Map(
        events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId != null
            ? [[event.turnItem.nativeItemRef.nativeId, event.turnItem] as const]
            : [],
        ),
      );
      assert.deepEqual(
        Object.fromEntries(
          [...items]
            .filter(([, item]) => item.type !== "assistant_message")
            .map(([id, item]) => [
              id,
              toolGroupAction({
                id,
                createdAt: DateTime.formatIso(item.updatedAt),
                label: item.title ?? "",
                tone: "tool",
                itemType: item.type,
                structuredPayload: item,
              }),
            ]),
        ),
        {
          "read-numbered": "read",
          "read-mixed": "read",
          grep: "code-search",
          glob: "code-search",
          "web-search": "search",
          "web-fetch": "search",
          browser: "browser",
          process: "other",
        },
      );
      assert.deepInclude(items.get("read-numbered") ?? {}, {
        toolName: "Read",
        input: { file_path: "indented.txt" },
        output: "draft\n  ready\n",
      });
      assert.include(items.get("read-mixed") ?? {}, {
        output: "  1|this is file content\nno prefix",
      });
      assert.include(items.get("grep") ?? {}, {
        type: "file_search",
        pattern: "draft",
        title: "Searched draft in src",
      });
      assert.include(items.get("glob") ?? {}, { type: "file_search", pattern: "*.txt" });
      assert.deepInclude(items.get("web-search") ?? {}, {
        title: "Web search: example docs",
        patterns: ["example docs"],
        results: [{ url: "https://example.test/docs" }],
      });
      assert.deepInclude(items.get("web-fetch") ?? {}, {
        type: "web_search",
        patterns: ["https://example.test/docs"],
      });
      assert.include(items.get("browser") ?? {}, {
        type: "dynamic_tool",
        toolSurface: "browser",
        toolName: "browser_navigate",
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("Hermes reports a denied edit without an applied diff", () =>
    Effect.gen(function* () {
      const { runtime } = yield* startHermesReplay(ProviderInstanceId.make("hermes-test"), {
        agentId: "hermes",
      });
      const events = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? runtime.respondToRuntimeRequest({
                requestId: event.runtimeRequest.id,
                decision: "decline",
              })
            : Effect.void,
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const failedEdit = events.find(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "failed",
      );
      assert.include(failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : {}, {
        diffStr: "Edit approval denied by ACP client; file was not modified.",
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("Hermes cancellation settles the running command as interrupted", () =>
    Effect.gen(function* () {
      const { runtime, providerThread, providerTurnId } = yield* startHermesReplay(
        ProviderInstanceId.make("hermes-test"),
        { agentId: "hermes" },
        "fixture:cancel",
      );
      const events = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          (event.turnItem.status === "running" || event.turnItem.status === "pending")
            ? runtime.interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
            : Effect.void,
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "interrupted" &&
            event.turnItem.exitCode === undefined,
        ),
      );
      const terminal = events.at(-1);
      assert.include(terminal ?? {}, { type: "turn.terminal", status: "interrupted" });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("Hermes prompt errors use the standard provider failure", () =>
    Effect.gen(function* () {
      const { runtime } = yield* startHermesReplay(
        ProviderInstanceId.make("hermes-test"),
        { agentId: "hermes" },
        "fixture:error",
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const terminal = events.at(-1);
      assert.deepInclude(terminal ?? {}, {
        type: "turn.terminal",
        status: "failed",
      });
      assert.equal(
        terminal?.type === "turn.terminal" ? terminal.failure?.message : undefined,
        "Hermes fixture model unavailable",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "Devin Stop reaps the foreground client terminal group and preserves a completed call's terminal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.exitCode(
          ChildProcess.make("mkfifo", ["foreground.fifo", "background.fifo"], { cwd }),
        );
        const { runtime, providerThread, providerTurnId } = yield* startDevinStopFixture(cwd);
        const readPids = (name: string) =>
          fs.readFileString(`${cwd}/${name}.fifo`).pipe(
            Effect.map((line) => {
              assert.match(line, /^\d+ \d+\n$/);
              return line.trim().split(" ").map(Number);
            }),
          );
        const background = yield* readPids("background");
        const foreground = yield* readPids("foreground");
        for (const pid of [-foreground[0]!, -background[0]!, ...foreground, ...background])
          process.kill(pid, 0);
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        });
        for (const pid of [-foreground[0]!, ...foreground]) {
          // A busy Mac still lists an ended group for a moment, and answers EPERM for it.
          assert.throws(() => process.kill(pid, 0), /ESRCH|EPERM/);
        }
        for (const pid of [-background[0]!, ...background]) process.kill(pid, 0);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "Stop retires a registry agent that ignores cancellation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const cancelFifo = `${cwd}/cancel.fifo`;
        yield* (yield* ChildProcessSpawner.ChildProcessSpawner).exitCode(
          ChildProcess.make("mkfifo", [cancelFifo]),
        );
        const { runtime, providerThread, providerTurnId } = yield* startDevinStopFixture(
          cwd,
          cancelFifo,
        );
        const interrupt = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.exit, Effect.forkScoped);
        const pid = Number(yield* fs.readFileString(cancelFifo));
        assert.isAbove(pid, 1);
        process.kill(pid, 0);
        yield* TestClock.adjust("20 seconds");
        assert.equal((yield* Fiber.join(interrupt))._tag, "Failure");
        assert.throws(() => process.kill(pid, 0), /ESRCH/);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("the agent process env names the thread it serves", () =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = acpMockAgentPath;
      const endpoint = "http://127.0.0.1:43123/mcp";
      const instanceId = ProviderInstanceId.make("acp-registry-thread-env");
      const threadId = ThreadId.make("thread-acp-registry-thread-env");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-registry-thread-env"),
        threadId,
        providerSessionId: "mcp-session-acp-registry-thread-env",
        providerInstanceId: instanceId,
        endpoint,
        authorizationHeader: "Bearer thread-env-token",
        browserToolsAvailable: false,
      });
      // Several agents can run from one directory at once; the spawn env is how
      // a process the agent starts (an MCP server, a shell tool) finds its own
      // SSHCode thread, the same way Claude and Codex sessions do.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnEnvironments: Array<Record<string, unknown> | undefined> = [];
      const capturingSpawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (command._tag === "StandardCommand") spawnEnvironments.push(command.options.env);
        }).pipe(Effect.andThen(spawner.spawn(command))),
      );
      const withCapturedSpawns = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner),
        );
      const adapter = yield* withCapturedSpawns(
        makeAcpRegistryAdapterV2({
          selfInvocation,
          instanceId,
          settings: yield* decodeAcpRegistryAdapterSettings({ agentId: "claude-acp" }),
          environment: {},
        }).pipe(
          Effect.provide(
            Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
              resolve: () =>
                Effect.succeed({
                  distribution: "local" as const,
                  spawn: {
                    command: process.execPath,
                    args: [mockAgentPath],
                    env: { T3_ACP_SESSION_LIFECYCLE: "1" },
                  },
                }),
            }),
          ),
        ),
      );
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* withCapturedSpawns(
        adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-registry-thread-env"),
          modelSelection,
          runtimePolicy,
        }),
      );
      yield* withCapturedSpawns(runtime.ensureThread({ threadId, modelSelection, runtimePolicy }));
      const agentEnvironment = spawnEnvironments.find(
        (environment) => environment?.T3_ACP_SESSION_LIFECYCLE === "1",
      );
      assert.isDefined(agentEnvironment, "the agent itself must have been spawned");
      assert.equal(agentEnvironment?.T3CODE_THREAD_ID, "thread-acp-registry-thread-env");
      assert.equal(agentEnvironment?.T3_ACP_MCP_ENDPOINT, endpoint);
      assert.equal(agentEnvironment?.T3_ACP_MCP_AUTHORIZATION, "Bearer thread-env-token");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it("preserves and sanitizes structured ACP errors without exposing arbitrary defects", () => {
    const limit = new EffectAcpErrors.AcpRequestError({
      code: -31001,
      errorMessage: "Rate limit exceeded for mistral (model: mistral-vibe-cli-latest).",
    });
    assert.deepEqual(acpRegistryPromptFailure("mistral-vibe", limit), {
      class: "usage_limit",
      message: limit.errorMessage,
      code: "-31001",
      retryable: false,
      usageLimitScope: "model",
      summary: "The provider’s rate limit was reached, so wait before you try again.",
    });
    assert.equal(acpRegistryPromptFailure("other-agent", limit).class, "usage_limit");
    assert.equal(
      acpRegistryPromptFailure("mistral-vibe", new Error("private defect")).message,
      "The agent could not finish this turn. Try again.",
    );
    const rejected = acpRegistryPromptFailure(
      "any-agent",
      new EffectAcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Request rejected. api_key=private-key https://example.test/?token=secret",
      }),
    );
    assert.include(rejected.message, "Request rejected.");
    assert.notInclude(rejected.message, "private-key");
    assert.notInclude(rejected.message, "token=secret");
  });
  it("is registered as a generic provider driver with schema defaults", () => {
    assert.isTrue(BUILT_IN_PROVIDER_ADAPTER_DRIVER_KINDS_V2.has(ACP_REGISTRY_PROVIDER));
    assert.equal(AcpRegistryAdapterV2Driver.driverKind, ACP_REGISTRY_PROVIDER);
    assert.deepEqual(AcpRegistryAdapterV2Driver.defaultConfig(), {
      source: "registry",
      commandArgs: [],
      enabled: true,
      agentId: "",
      commandPath: "",
      authMethodId: "",
      distribution: "auto",
      customModels: [],
      hiddenModelPrefixes: [],
    });
  });

  it.effect.each([
    { does: "replies", args: [], expected: "The background agent is done." },
    // The question waits for the run the wake opens, instead of being refused unseen.
    { does: "asks", args: ["asks"], expected: "The answer was allow_once." },
    { does: "only asks", args: ["asks-first"], expected: "The answer was allow_once." },
    { does: "asks a question", args: ["form"], expected: "The answer was main." },
  ])("asks for a new turn when Copilot $does after its background agent ends", (wake) =>
    Effect.gen(function* () {
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const script = yield* (yield* Path.Path).fromFileUrl(
        new URL("../testkit/fixtures/copilot_background_reply/agent.mjs", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acpRegistry_copilot");
      const adapter = yield* AcpRegistryAdapterV2Driver.create({
        instanceId,
        displayName: undefined,
        environment: [],
        enabled: true,
        config: yield* decodeAcpRegistryAdapterSettings({ agentId: "github-copilot-cli" }),
      }).pipe(
        Effect.provide(
          Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
            resolve: () =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: { command: process.execPath, args: [script, ...wake.args] },
              }),
          }),
        ),
      );
      const threadId = ThreadId.make("copilot-background");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("copilot-background"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turn = { threadId, providerThread, instanceId, runtimePolicy };
      yield* runtime.startTurn(makeTurnInput({ ...turn, now: yield* DateTime.now }));
      const finishTurn = runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? runtime.respondToRuntimeRequest({
                requestId: event.runtimeRequest.id,
                ...(event.runtimeRequest.kind === "user_input"
                  ? { answers: { answer: "main" } }
                  : { decision: "accept" as const }),
              })
            : Effect.void,
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      yield* finishTurn;
      const request = yield* requests.take;
      assert.equal(request.threadId, threadId);
      yield* runtime.startTurn(
        makeTurnInput({
          ...turn,
          now: yield* DateTime.now,
          ordinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );
      const reply = Array.from(yield* finishTurn).findLast(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      assert.equal(
        reply?.type === "turn_item.updated" &&
          reply.turnItem.type === "assistant_message" &&
          reply.turnItem.text,
        wake.expected,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerTest,
          ProviderContinuationRequests.layer,
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        ),
      ),
      Effect.scoped,
    ),
  );

  /** A registry agent played by a fixture script, with its first turn started. */
  const startScriptedAgent = Effect.fn("startScriptedAgent")(function* (
    agentId: string,
    fixture: string,
    options: {
      readonly args?: ReadonlyArray<string>;
      readonly interactionMode?: "plan";
      readonly environment?: ProviderInstanceEnvironment;
    } = {},
  ) {
    const script = yield* (yield* Path.Path).fromFileUrl(
      new URL(`../testkit/fixtures/${fixture}/agent.mjs`, import.meta.url),
    );
    const instanceId = ProviderInstanceId.make(`acpRegistry_${agentId}`);
    const adapter = yield* AcpRegistryAdapterV2Driver.create({
      instanceId,
      displayName: undefined,
      environment: options.environment ?? [],
      enabled: true,
      config: yield* decodeAcpRegistryAdapterSettings({ agentId }),
    }).pipe(
      Effect.provide(
        Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
          resolve: (_settings, _cwd, env) =>
            Effect.succeed({
              distribution: "local" as const,
              spawn: {
                command: process.execPath,
                args: [script, ...(options.args ?? [])],
                ...(env === undefined ? {} : { env }),
              },
            }),
        }),
      ),
    );
    const threadId = ThreadId.make(fixture);
    const modelSelection = { instanceId, model: "default" };
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: options.interactionMode ?? "default",
      cwd: process.cwd(),
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(fixture),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    const turn = { threadId, providerThread, instanceId, runtimePolicy };
    yield* runtime.startTurn(makeTurnInput({ ...turn, now: yield* DateTime.now }));
    const story: Array<string> = [];
    // One by one: a stream cut at the end of a turn drops what came in the same batch after it.
    const events = yield* Stream.toQueue(runtime.events, { capacity: "unbounded" });
    return {
      threadId,
      /** Runs until a turn ends and tells what the chat has shown so far. */
      finishTurn: Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal") return story;
          if (event.type !== "turn_item.updated") continue;
          const item = event.turnItem;
          // A subagent's prompt, in its own thread.
          if (item.type === "user_message") continue;
          const line =
            item.type === "assistant_message"
              ? `says ${item.text}`
              : item.type === "proposed_plan"
                ? `plans ${item.markdown}`
                : item.type === "compaction" && item.status === "completed"
                  ? `compacted ${item.beforeTokenCount} to ${item.afterTokenCount}: ${item.summary}`
                  : `${item.type} ${item.status}`;
          if (!story.includes(line)) story.push(line);
        }
      }),
      startNext: Effect.fnUntraced(function* (
        from: Pick<
          Parameters<typeof makeTurnInput>[0],
          "messageCreatedBy" | "messageCreationSource" | "messageText"
        > = {},
      ) {
        yield* runtime.startTurn(
          makeTurnInput({ ...turn, now: yield* DateTime.now, ordinal: 2, ...from }),
        );
      }),
    };
  });
  const continuation = { messageCreatedBy: "agent", messageCreationSource: "provider" } as const;
  const scriptedAgentLayer = Layer.mergeAll(
    layerTest,
    ProviderContinuationRequests.layer,
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  );

  it.effect(
    "keeps Qwen's background work open and asks for a new turn when Qwen answers its end",
    () =>
      Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const fileSystem = yield* FileSystem.FileSystem;
        const answerFile = `${yield* fileSystem.makeTempDirectoryScoped()}/agent_1.jsonl`;
        const line = (type: string, ...parts: ReadonlyArray<object>) =>
          `${encodeJson({ type, message: { parts } })}\n`;
        yield* fileSystem.writeFileString(
          answerFile,
          [
            line("user", { text: "Look around." }),
            line("assistant", { text: "First a look.", functionCall: { name: "glob" } }),
            line("tool_result", { functionResponse: { name: "glob" } }),
            line("assistant", { text: "Hm.", thought: true }, { text: "There are 42." }),
          ].join(""),
        );
        const agent = yield* startScriptedAgent("qwen-code", "qwen_background_work", {
          args: [answerFile],
        });
        yield* agent.finishTurn;
        assert.equal((yield* requests.take).threadId, agent.threadId);
        yield* agent.startNext(continuation);
        assert.deepEqual(yield* agent.finishTurn, [
          "command_execution pending",
          "command_execution running",
          "subagent running",
          "says Both are running.",
          "command_execution completed",
          "says There are 42.",
          "subagent completed",
          "says The build passed.",
        ]);
      }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.effect.each(["kimi", "qwen-code"])(
    "shows the plan %s hands in and leaves the decision to the person, also with full access",
    (agentId) =>
      Effect.gen(function* () {
        const agent = yield* startScriptedAgent(agentId, "plan_review", {
          args: [agentId],
          interactionMode: "plan",
        });
        const shown = [
          "dynamic_tool pending",
          "plans # Plan\n\n1. Write a.txt",
          "dynamic_tool completed",
        ];
        assert.deepEqual(yield* agent.finishTurn, shown);
        yield* agent.startNext();
        assert.deepEqual(yield* agent.finishTurn, [...shown, "says Mode plan."]);
      }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.effect.each(["kimi", "minimax-code", "mistral-vibe"])(
    "shows the subagents %s starts, with their answers",
    (agentId) =>
      Effect.gen(function* () {
        const dataDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const agent = yield* startScriptedAgent(agentId, "subagent_calls", {
          args: [agentId],
          // MiniMax Code starts only with a folder of its own.
          environment: [{ name: "MINIMAX_DATA_DIR", value: dataDir, sensitive: false }],
        });
        assert.deepEqual(yield* agent.finishTurn, [
          "subagent running",
          ...(agentId === "mistral-vibe"
            ? []
            : [
                "says There are 42.",
                "subagent completed",
                "says The model is gone.",
                "subagent failed",
              ]),
          // The one in the background, whose end no program reports.
          "subagent idle",
        ]);
      }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.live.each([
    ["kimi", "190020 to 25642: undefined", "1020 to 251: undefined"],
    ["qwen-code", "190020 to 25642: undefined", "1020 to 251: undefined"],
    [
      "mistral-vibe",
      "undefined to undefined: undefined",
      "undefined to undefined: The user asked for a plan.",
    ],
  ] as const)(
    "shows a compaction of %s as one, not as reply text or tools",
    ([agentId, byItself, asked]) =>
      Effect.gen(function* () {
        const agent = yield* startScriptedAgent(agentId, "compaction_reports", { args: [agentId] });
        const running = agentId === "qwen-code" ? [] : ["compaction running"];
        const first = ["says Before.", ...running, `compacted ${byItself}`, "says After."];
        assert.deepEqual(yield* agent.finishTurn, first);
        yield* agent.startNext({ messageText: "/compact" });
        assert.deepEqual(yield* agent.finishTurn, [
          ...first,
          ...(agentId === "qwen-code" ? ["compaction running"] : []),
          `compacted ${asked}`,
        ]);
      }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.live("ends the row of a compaction Qwen Code began and then refused", () =>
    Effect.gen(function* () {
      const agent = yield* startScriptedAgent("qwen-code", "compaction_reports", {
        args: ["qwen-code", "refuse"],
      });
      const first = yield* agent.finishTurn.pipe(Effect.map((story) => story.length));
      yield* agent.startNext({ messageText: "/compact" });
      assert.deepEqual((yield* agent.finishTurn).slice(first), [
        "compaction running",
        "compaction failed",
      ]);
    }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.live("shows the turn Kimi Code starts by itself when background work ends", () =>
    Effect.gen(function* () {
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const fileSystem = yield* FileSystem.FileSystem;
      const signal = `${yield* fileSystem.makeTempDirectoryScoped()}/build-ended`;
      const agent = yield* startScriptedAgent("kimi", "kimi_own_turn", { args: [signal] });
      yield* agent.finishTurn;
      yield* fileSystem.writeFileString(signal, "");
      assert.equal((yield* requests.take).threadId, agent.threadId);
      yield* agent.startNext(continuation);
      assert.deepEqual(yield* agent.finishTurn, [
        "command_execution pending",
        "command_execution running",
        "says The build runs.",
        "command_execution completed",
        "says The build passed.",
      ]);
    }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.live("shows Hermes' subagents, and the turn it starts by itself with their answers", () =>
    Effect.gen(function* () {
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const fileSystem = yield* FileSystem.FileSystem;
      const signal = `${yield* fileSystem.makeTempDirectoryScoped()}/subagents-ended`;
      const agent = yield* startScriptedAgent("hermes", "hermes_own_turn", { args: [signal] });
      const first = [
        "subagent running",
        "says No model.",
        "subagent failed",
        "says They run.",
        "subagent idle",
      ];
      assert.deepEqual(yield* agent.finishTurn, first);
      yield* fileSystem.writeFileString(signal, "");
      assert.equal((yield* requests.take).threadId, agent.threadId);
      yield* agent.startNext(continuation);
      assert.deepEqual(yield* agent.finishTurn, [...first, "says There are 42."]);
    }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.effect("answers the next message after Hermes was killed in the middle of a turn", () =>
    Effect.gen(function* () {
      const agent = yield* startScriptedAgent("hermes", "hermes_lost_turn");
      assert.deepEqual(yield* agent.finishTurn, ["says Here I am."]);
    }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.live("waits until Kimi Code's own turn is over before it hands over the next message", () =>
    Effect.gen(function* () {
      const agent = yield* startScriptedAgent("kimi", "kimi_own_turn");
      yield* agent.finishTurn;
      yield* agent.startNext();
      const story = yield* agent.finishTurn;
      assert.deepEqual(story.slice(-2), ["says The build passed.", "says Here is the answer."]);
    }).pipe(Effect.provide(scriptedAgentLayer), Effect.scoped),
  );

  it.effect("treats an unfinished ACP checklist update as a completed snapshot", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const replayDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-todo-snapshot-",
      });
      const statusPath = path.join(replayDir, "status.json");
      const outbound = (method: string, params: unknown = "<any>") => ({
        type: "expect_outbound",
        frame: { kind: "request", method, params },
      });
      const answer = (method: string, result: unknown) => ({
        type: "emit_inbound",
        frame: { kind: "response", method, result },
      });
      const notification = (method: string, params: unknown) => ({
        type: "emit_inbound",
        frame: { kind: "notification", method, params },
      });
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: ACP_REGISTRY_PROVIDER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "unfinished-todo-snapshot",
          entries: [
            outbound("initialize"),
            answer("initialize", {
              protocolVersion: 1,
              agentCapabilities: { loadSession: false },
              authMethods: [{ id: "test", name: "Test" }],
            }),
            outbound("session/new"),
            answer("session/new", { sessionId: "agent-session" }),
            outbound("session/prompt"),
            notification("session/update", {
              sessionId: "agent-session",
              update: {
                sessionUpdate: "plan",
                entries: [
                  { content: "Started step", priority: "medium", status: "in_progress" },
                  { content: "Later step", priority: "medium", status: "pending" },
                ],
              },
            }),
            answer("session/prompt", { stopReason: "end_turn" }),
          ] as never,
        },
        ACP_REGISTRY_PROVIDER,
      );
      const instanceId = ProviderInstanceId.make("acp-registry-todo-snapshot");
      const adapter = yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId,
        settings: yield* decodeAcpRegistryAdapterSettings({
          agentId: "fixture-agent",
          authMethodId: "test",
        }),
        environment: {},
        makeRuntime: makeAcpReplayRuntime({
          transcript,
          statusPath,
          scriptPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
          ),
          childProcessSpawner,
          fileSystem,
        }),
      }).pipe(Effect.provide(layerInjectedRuntimeCatalog));
      const threadId = ThreadId.make("thread-acp-registry-todo-snapshot");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: replayDir,
      });
      const events = yield* Effect.gen(function* () {
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-todo-snapshot"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        return Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
      }).pipe(Effect.scoped);
      const todoItem = events.find(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "todo_list",
      );
      assert.equal(
        todoItem?.type === "turn_item.updated" ? todoItem.turnItem.status : undefined,
        "completed",
      );
      yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  describe("the agent's own mode picker", () => {
    type Frame = Record<string, unknown>;
    const outbound = (method: string, params: unknown = "<any>"): Frame => ({
      type: "expect_outbound",
      frame: { kind: "request", method, params },
    });
    const answer = (method: string, result: unknown): Frame => ({
      type: "emit_inbound",
      frame: { kind: "response", method, result },
    });
    const permissionModeOption = (currentValue: string) => ({
      id: "permission-mode",
      name: "Permission mode",
      category: "mode",
      type: "select",
      currentValue,
      options: ["ask", "auto"].map((value) => ({ value, name: value })),
    });

    // A scripted ACP v1 agent: initialize, session/new answered with `setup`,
    // then the frames T3 must send (and the agent's answers) to apply the
    // user's stored pick from the agent's mode picker.
    const openWithStoredModePick = Effect.fn("openWithStoredModePick")(function* (input: {
      readonly setup: unknown;
      readonly modeFrames: ReadonlyArray<Frame>;
      readonly storedModePick: string;
      readonly storedOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
      readonly failsConfiguration?: boolean;
      readonly storedModel?: string;
      readonly rejectedMessage?: string;
      readonly runtimeMode?: "approval-required" | "auto" | "full-access";
      readonly liveRuntimeMode?: "approval-required" | "auto" | "full-access";
      /** False when the agent never answers the live change. The first mode is then picked again. */
      readonly answersLiveMode?: false;
    }) {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const replayDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-mode-pick-",
      });
      const statusPath = path.join(replayDir, "status.json");
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: ACP_REGISTRY_PROVIDER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "stored-mode-pick",
          entries: [
            outbound("initialize"),
            answer("initialize", {
              protocolVersion: 1,
              agentCapabilities: { loadSession: false },
              authMethods: [{ id: "test", name: "Test" }],
            }),
            outbound("session/new"),
            answer("session/new", { sessionId: "agent-session", ...(input.setup as object) }),
            ...input.modeFrames,
          ] as never,
        },
        ACP_REGISTRY_PROVIDER,
      );
      const instanceId = ProviderInstanceId.make("acp-registry-mode-pick");
      const adapter = yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId,
        settings: yield* decodeAcpRegistryAdapterSettings({
          agentId: "fixture-agent",
          authMethodId: "test",
        }),
        environment: {},
        makeRuntime: makeAcpReplayRuntime({
          transcript,
          statusPath,
          scriptPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
          ),
          childProcessSpawner,
          fileSystem,
        }),
      }).pipe(Effect.provide(layerInjectedRuntimeCatalog));
      yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-acp-registry-mode-pick"),
          providerSessionId: ProviderSessionId.make("provider-session-mode-pick"),
          modelSelection: {
            instanceId,
            model: input.storedModel ?? "default",
            options: input.storedOptions ?? [
              { id: ACP_SESSION_MODE_OPTION_ID, value: input.storedModePick },
            ],
          },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: input.runtimeMode ?? "approval-required",
            interactionMode: "default",
            cwd: replayDir,
          }),
        })
        .pipe(
          Effect.tap((runtime) =>
            Effect.gen(function* () {
              if (input.liveRuntimeMode === undefined) return;
              const providerThread = yield* runtime.ensureThread({
                threadId: ThreadId.make("thread-acp-registry-mode-pick"),
                modelSelection: { instanceId, model: input.storedModel ?? "default" },
                runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                  runtimeMode: input.runtimeMode ?? "approval-required",
                  interactionMode: "default",
                  cwd: replayDir,
                }),
              });
              assert.isDefined(runtime.setRuntimeMode);
              const pick = (runtimeMode: "approval-required" | "auto" | "full-access") =>
                runtime.setRuntimeMode!({ providerThreadId: providerThread.id, runtimeMode });
              if (input.answersLiveMode !== false) return yield* pick(input.liveRuntimeMode);
              const change = yield* Effect.forkChild(pick(input.liveRuntimeMode), {
                startImmediately: true,
              });
              // The last two frames are the mode picked after it, and its answer.
              const received = `"cursor":${transcript.entries.length - 2},`;
              while (!(yield* fileSystem.readFileString(statusPath)).includes(received))
                yield* Effect.promise(
                  () => new Promise<void>((resolve) => void setImmediate(resolve)),
                );
              yield* TestClock.adjust("10 seconds");
              assert.equal(yield* Fiber.join(change), "unanswered");
              yield* pick(input.runtimeMode ?? "approval-required");
            }),
          ),
          Effect.match({
            onFailure: (error) => {
              assert.equal(input.failsConfiguration, true);
              if (input.rejectedMessage !== undefined)
                assert.equal(makeProviderFailure({ cause: error }).message, input.rejectedMessage);
            },
            onSuccess: () => assert.notEqual(input.failsConfiguration, true),
          }),
          Effect.scoped,
        );
      // Closing the session stops the agent, which writes its replay status in
      // the same tick as its last answer. The script must be consumed exactly.
      yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
    });

    const modelOptions = [
      { id: "fast", name: "Fast", category: "model", type: "boolean", currentValue: false },
      {
        id: " ",
        name: "Unnamed",
        category: "model",
        type: "select",
        currentValue: "unaddressable",
        options: [{ value: "unaddressable", name: "Unaddressable" }],
      },
      {
        id: "provider",
        name: "Provider",
        category: "model",
        type: "select",
        currentValue: "gateway",
        options: [
          {
            group: "hosted",
            name: "Hosted",
            options: [
              { value: "gateway", name: "Gateway" },
              { value: "codex", name: "Codex" },
            ],
          },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "later-model",
        options: [{ value: "later-model", name: "Later model" }],
      },
    ] as const;

    it.effect("discovers and writes the first usable model select, including grouped choices", () =>
      Effect.gen(function* () {
        const catalog = acpRegistryProbeResult(ProviderInstanceId.make("acp-registry-mode-pick"), {
          sessionId: "agent-session",
          initializeResult: { protocolVersion: 1 },
          sessionSetupResult: {
            sessionId: "agent-session",
            configOptions: modelOptions.map((option) =>
              option.id === "provider"
                ? {
                    ...option,
                    options: [{ ...option.options[0], groupId: option.options[0].group }],
                  }
                : option,
            ),
          },
          modelConfigId: "provider",
        });
        assert.deepEqual(
          catalog.models.map((model) => model.id),
          ["gateway", "codex"],
        );
        assert.equal(catalog.currentModelId, "gateway");
        yield* openWithStoredModePick({
          setup: { configOptions: modelOptions },
          storedModel: "codex",
          storedModePick: "unused",
          storedOptions: [],
          modeFrames: [
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "provider",
              value: "codex",
            }),
            answer("session/set_config_option", {
              configOptions: modelOptions.map((option) =>
                option.id === "provider" ? { ...option, currentValue: "codex" } : option,
              ),
            }),
          ],
        });
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );

    it.effect.each(["config", "legacy"] as const)(
      "explains a refused model selection through %s model writes",
      (protocol) =>
        openWithStoredModePick({
          setup:
            protocol === "config"
              ? {
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "default",
                      options: ["default", "named"].map((value) => ({ value, name: value })),
                    },
                  ],
                }
              : {
                  models: {
                    currentModelId: "default",
                    availableModels: ["default", "named"].map((modelId) => ({
                      modelId,
                      name: modelId,
                    })),
                  },
                },
          storedModePick: "unused",
          storedOptions: [],
          storedModel: "named",
          failsConfiguration: true,
          rejectedMessage:
            'The agent did not accept the model "named". Choose another model for this provider, then retry.',
          modeFrames: [
            outbound(protocol === "config" ? "session/set_config_option" : "session/set_model"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: protocol === "config" ? "session/set_config_option" : "session/set_model",
                error: { code: -32602, message: "Invalid provider" },
              },
            },
          ],
        }).pipe(Effect.provide(layerTest), Effect.scoped),
    );

    it.effect.each([-32602, -32603])(
      "keeps the current lower effort when the agent rejects a higher one (code %s)",
      (code) =>
        openWithStoredModePick({
          setup: {
            configOptions: [
              {
                id: "thinking",
                name: "Thinking",
                type: "select",
                currentValue: "low",
                options: ["low", "high"].map((value) => ({ value, name: value })),
              },
            ],
          },
          storedModePick: "unused",
          storedOptions: [{ id: "thinking", value: "high" }],

          modeFrames: [
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "thinking",
              value: "high",
            }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/set_config_option",
                error: { code, message: code === -32602 ? "Invalid value" : "Internal error" },
              },
            },
          ],
        }).pipe(Effect.provide(layerTest), Effect.scoped),
    );

    it.effect("switches an agent that only advertises modes with session/set_mode", () =>
      openWithStoredModePick({
        setup: {
          modes: {
            currentModeId: "default",
            availableModes: ["default", "autoEdit"].map((id) => ({ id, name: id })),
          },
        },
        modeFrames: [
          outbound("session/set_mode", { sessionId: "agent-session", modeId: "autoEdit" }),
          answer("session/set_mode", {}),
        ],
        storedModePick: "default",
        runtimeMode: "auto",
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );

    it.effect("applies the lock to an already open Devin-shaped session", () => {
      const mode = (currentValue: string) => ({
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue,
        options: ["code", "smart", "ask", "plan", "bypassPermissions"].map((value) => ({
          value,
          name: value,
        })),
      });
      return openWithStoredModePick({
        setup: { configOptions: [mode("code")] },
        storedModePick: "unused",
        storedOptions: [{ id: "mode", value: "bypassPermissions" }],
        runtimeMode: "approval-required",
        liveRuntimeMode: "auto",
        modeFrames: [
          outbound("session/set_config_option", {
            sessionId: "agent-session",
            configId: "mode",
            value: "smart",
          }),
          answer("session/set_config_option", { configOptions: [mode("smart")] }),
        ],
      }).pipe(Effect.provide(layerTest), Effect.scoped);
    });

    // The change holds back Stop and everything else the chat does next. The agent may have made
    // it all the same, so going back to the mode before is said to it as well.
    it.effect("stops waiting for an agent that never answers a mode change", () =>
      openWithStoredModePick({
        setup: {
          modes: {
            currentModeId: "default",
            availableModes: ["default", "autoEdit"].map((id) => ({ id, name: id })),
          },
        },
        storedModePick: "default",
        runtimeMode: "approval-required",
        liveRuntimeMode: "auto",
        answersLiveMode: false,
        modeFrames: [
          outbound("session/set_mode", { sessionId: "agent-session", modeId: "autoEdit" }),
          outbound("session/set_mode", { sessionId: "agent-session", modeId: "default" }),
          answer("session/set_mode", {}),
        ],
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );

    it.effect("says a mode option again after a change to it was never answered", () => {
      const mode = (currentValue: string) => ({
        ...permissionModeOption(currentValue),
        options: ["code", "smart", "bypassPermissions"].map((value) => ({ value, name: value })),
      });
      const change = (value: string) =>
        outbound("session/set_config_option", {
          sessionId: "agent-session",
          configId: "permission-mode",
          value,
        });
      return openWithStoredModePick({
        setup: { configOptions: [mode("code")] },
        storedModePick: "unused",
        runtimeMode: "approval-required",
        liveRuntimeMode: "auto",
        answersLiveMode: false,
        modeFrames: [
          change("smart"),
          change("code"),
          answer("session/set_config_option", { configOptions: [mode("code")] }),
        ],
      }).pipe(Effect.provide(layerTest), Effect.scoped);
    });

    it.effect("switches a mode config option under its own id", () =>
      openWithStoredModePick({
        setup: { configOptions: [permissionModeOption("ask")] },
        modeFrames: [
          outbound("session/set_config_option", {
            sessionId: "agent-session",
            configId: "permission-mode",
            value: "auto",
          }),
          answer("session/set_config_option", { configOptions: [permissionModeOption("auto")] }),
        ],
        storedModePick: "auto",
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );
  });

  describe("the agent's own pickers", () => {
    type Frame = Record<string, unknown>;
    const outbound = (method: string, params: unknown = "<any>"): Frame => ({
      type: "expect_outbound",
      frame: { kind: "request", method, params },
    });
    const answer = (method: string, result: unknown): Frame => ({
      type: "emit_inbound",
      frame: { kind: "response", method, result },
    });
    const permissionModeOption = (currentValue: string) => ({
      id: "permission-mode",
      name: "Permission mode",
      category: "mode",
      type: "select",
      currentValue,
      options: ["ask", "auto"].map((value) => ({ value, name: value })),
    });

    const openWithStoredPicks = Effect.fn("openWithStoredPicks")(function* (input: {
      readonly setup: unknown;
      readonly pickFrames: ReadonlyArray<Frame>;
      readonly customModels?: ReadonlyArray<string>;
      readonly storedModel?: string;
      readonly storedModePick?: string;
      readonly turnEfforts?: readonly string[];
      readonly turnModels?: ReadonlyArray<string>;
      readonly rejectedModel?: string;
    }) {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const replayDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-stored-picks-",
      });
      const statusPath = path.join(replayDir, "status.json");
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: ACP_REGISTRY_PROVIDER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "stored-picks",
          entries: [
            outbound("initialize"),
            answer("initialize", {
              protocolVersion: 1,
              agentCapabilities: { loadSession: false },
              authMethods: [{ id: "test", name: "Test" }],
            }),
            outbound("session/new"),
            answer("session/new", { sessionId: "agent-session", ...(input.setup as object) }),
            ...input.pickFrames,
          ] as never,
        },
        ACP_REGISTRY_PROVIDER,
      );
      const instanceId = ProviderInstanceId.make("acp-registry-stored-picks");
      let published: AcpRegistryLiveConfiguration | undefined;
      const adapter = yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId,
        settings: yield* decodeAcpRegistryAdapterSettings({
          agentId: "fixture-agent",
          authMethodId: "test",
          customModels: input.customModels ?? [],
        }),
        environment: {},
        makeRuntime: makeAcpReplayRuntime({
          customModels: input.customModels,
          transcript,
          statusPath,
          scriptPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
          ),
          childProcessSpawner,
          fileSystem,
        }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerInjectedRuntimeCatalog,
            Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
              withForegroundStartup: (_startupKey, effect) => effect,
              publishLiveConfiguration: (_instanceId, configuration) =>
                Effect.sync(() => {
                  published = configuration;
                }),
            }),
          ),
        ),
      );
      const threadId = ThreadId.make("thread-acp-registry-stored-picks");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: replayDir,
      });
      const stored: ModelSelection = {
        instanceId,
        model: input.storedModel ?? "default",
        ...(input.storedModePick === undefined
          ? {}
          : { options: [{ id: ACP_SESSION_MODE_OPTION_ID, value: input.storedModePick }] }),
      };
      const notices: string[] = [];
      const configurations: Array<AcpRegistryLiveConfiguration | undefined> = [];
      yield* Effect.gen(function* () {
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-stored-picks"),
          modelSelection: stored,
          runtimePolicy,
        });
        configurations.push(published);
        if (input.turnModels === undefined) return;
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: stored,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        let current = stored;
        for (const [index, model] of input.turnModels.entries()) {
          const effort = input.turnEfforts?.[index];
          const target: ModelSelection = {
            instanceId,
            model,
            ...(effort ? { options: [{ id: "effort", value: effort }] } : {}),
          };
          const plan = yield* adapter.planSelectionTransition({
            current,
            target,
            sessionCapabilities: runtime.providerSession.capabilities,
          });
          assert.equal(plan.type, "apply_on_next_turn");
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now,
              ordinal: index + 1,
              modelSelection: target,
            }),
          );
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice")
                  notices.push(event.turnItem.message);
                if (event.type === "turn.terminal") {
                  assert.equal(event.status, "completed", event.failure?.message);
                }
              }),
            ),
          );
          configurations.push(published);
          current = target;
        }
      }).pipe(
        Effect.match({
          onFailure: (error) => {
            if (input.rejectedModel === undefined) throw error;
            if (input.turnModels) {
              if (!isTurnStartError(error)) return assert.fail("Expected a turn start failure.");
              assert.isTrue(error.refusedBeforePrompt);
            }
            assert.equal(
              makeProviderFailure({ cause: error }).message,
              `The agent did not accept the model "${input.rejectedModel}". Choose another model for this provider, then retry.`,
            );
          },
          onSuccess: () => assert.isUndefined(input.rejectedModel),
        }),
        Effect.scoped,
      );

      yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
      return { configurations, notices };
    });

    const modelOption = (id: string, currentValue: string, grouped = false) => ({
      id,
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: grouped
        ? [{ group: "models", name: "Models", options: [{ value: "default", name: "Default" }] }]
        : [{ value: "auto", name: "Auto" }],
    });
    const configOptionUpdate = (configOptions: ReadonlyArray<unknown>): Frame => ({
      type: "emit_inbound",
      frame: {
        kind: "notification",
        method: "session/update",
        params: {
          sessionId: "agent-session",
          update: { sessionUpdate: "config_option_update", configOptions },
        },
      },
    });
    const prompt = (...updates: ReadonlyArray<Frame>): ReadonlyArray<Frame> => [
      outbound("session/prompt"),
      {
        type: "emit_inbound",
        frame: {
          kind: "notification",
          method: "session/update",
          params: {
            sessionId: "agent-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
          },
        },
      },
      ...updates,
      answer("session/prompt", { stopReason: "end_turn" }),
    ];
    it.effect("opens when a stored legacy mode is not offered by the mode config option", () =>
      openWithStoredPicks({
        setup: {
          modes: {
            currentModeId: "default",
            availableModes: ["default", "autoEdit"].map((id) => ({ id, name: id })),
          },
          configOptions: [permissionModeOption("ask")],
        },
        pickFrames: [],
        storedModePick: "autoEdit",
      }).pipe(Effect.provide(layerTest)),
    );

    it.effect("uses a lower advertised effort and explains it once across turns", () =>
      Effect.gen(function* () {
        const option = (currentValue: string) => ({
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue,
          options: ["low", "medium"].map((value) => ({ value, name: value })),
        });
        const { notices } = yield* openWithStoredPicks({
          setup: { configOptions: [option("low")] },
          turnModels: ["default", "default", "default"],
          turnEfforts: ["low", "high", "high"],
          pickFrames: [
            ...prompt(),
            outbound("session/set_config_option", {
              sessionId: "agent-session",
              configId: "effort",
              value: "medium",
            }),
            answer("session/set_config_option", { configOptions: [option("medium")] }),
            ...prompt(),
            ...prompt(),
          ],
        });
        assert.lengthOf(notices, 1);
        assert.include(notices[0]!, "Using medium");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );
    const setModel = (modelId: string): ReadonlyArray<Frame> => [
      outbound("session/set_model", { sessionId: "agent-session", modelId }),
      answer("session/set_model", {}),
    ];

    it.effect(
      "discovers session models and switches through live model configuration changes",
      () =>
        Effect.gen(function* () {
          const flatOption = (current: string) => modelOption("live-model", current);
          const groupedOption = (current: string) =>
            modelOption("replacement-model", current, true);
          const { configurations } = yield* openWithStoredPicks({
            setup: {
              models: {
                currentModelId: "hermes",
                availableModels: ["hermes", "auto", "default"].map((modelId) => ({
                  modelId,
                  name: modelId,
                })),
              },
            },
            customModels: ["custom-model"],
            storedModel: "default",
            turnModels: [
              "hermes",
              "custom-model",
              "auto",
              "default",
              "hermes",
              "custom-model",
              "auto",
              "custom-model",
              "default",
              "hermes",
            ],
            pickFrames: [
              ...setModel("default"),
              ...setModel("hermes"),
              ...prompt(),
              ...setModel("custom-model"),
              ...prompt(),
              ...setModel("auto"),
              ...prompt(),
              ...setModel("default"),
              ...prompt(),
              ...setModel("hermes"),
              ...prompt(configOptionUpdate([flatOption("hermes")])),
              outbound("session/set_config_option", {
                sessionId: "agent-session",
                configId: "live-model",
                value: "custom-model",
              }),
              answer("session/set_config_option", { configOptions: [flatOption("custom-model")] }),
              ...prompt(),
              outbound("session/set_config_option", {
                sessionId: "agent-session",
                configId: "live-model",
                value: "auto",
              }),
              answer("session/set_config_option", { configOptions: [flatOption("auto")] }),
              ...prompt(configOptionUpdate([groupedOption("auto")])),
              outbound("session/set_config_option", {
                sessionId: "agent-session",
                configId: "replacement-model",
                value: "custom-model",
              }),
              answer("session/set_config_option", {
                configOptions: [groupedOption("custom-model")],
              }),
              ...prompt(),
              outbound("session/set_config_option", {
                sessionId: "agent-session",
                configId: "replacement-model",
                value: "default",
              }),
              answer("session/set_config_option", { configOptions: [groupedOption("default")] }),
              ...prompt(configOptionUpdate([])),
              ...setModel("hermes"),
              ...prompt(),
            ],
          });
          assert.deepEqual(
            configurations.map((configuration) => ({
              models: configuration?.models.map((model) => model.id),
              current: configuration?.currentModelId,
            })),
            [
              { models: ["hermes", "auto", "default"], current: "default" },
              { models: ["hermes", "auto", "default"], current: "hermes" },
              { models: ["hermes", "auto", "default"], current: null },
              { models: ["hermes", "auto", "default"], current: "auto" },
              { models: ["hermes", "auto", "default"], current: "default" },
              { models: ["auto"], current: null },
              { models: ["auto"], current: null },
              { models: ["default"], current: null },
              { models: ["default"], current: null },
              { models: ["hermes", "auto", "default"], current: "default" },
              { models: ["hermes", "auto", "default"], current: "hermes" },
            ],
          );
        }).pipe(Effect.provide(layerTest), Effect.scoped),
    );

    it.effect.each([
      "config",
      "legacy",
      "updated-config",
      "removed-config",
      "configuration-update",
      "unavailable-before-configuration",
    ] as const)(
      "rejects an unavailable explicit model in a %s catalog before inference",
      (catalog) => {
        const duringTurn = catalog === "updated-config" || catalog === "removed-config";
        const duringConfiguration = catalog === "configuration-update";
        const changesOptions =
          duringConfiguration || catalog === "unavailable-before-configuration";
        const model = duringTurn || duringConfiguration ? "hermes" : "missing";
        const restrictedOption = {
          ...modelOption("model", "other"),
          options: [{ value: "other", name: "Other" }],
        };
        return openWithStoredPicks({
          setup: {
            ...(catalog === "legacy" || catalog === "removed-config"
              ? {
                  models: {
                    currentModelId: "other",
                    availableModels: [{ modelId: "other", name: "Other" }],
                  },
                }
              : {}),
            configOptions:
              catalog === "legacy"
                ? []
                : [
                    {
                      ...modelOption("model", "hermes"),
                      options: [{ value: "hermes", name: "Hermes" }],
                    },
                    ...(changesOptions ? [permissionModeOption("ask")] : []),
                  ],
          },
          storedModel: model,
          ...(duringTurn ? { turnModels: [model, model] } : {}),
          ...(changesOptions ? { storedModePick: "auto" } : {}),
          rejectedModel: model,
          pickFrames: duringTurn
            ? prompt(configOptionUpdate(catalog === "removed-config" ? [] : [restrictedOption]))
            : duringConfiguration
              ? [
                  outbound("session/set_config_option", {
                    sessionId: "agent-session",
                    configId: "permission-mode",
                    value: "auto",
                  }),
                  answer("session/set_config_option", {
                    configOptions: [restrictedOption, permissionModeOption("auto")],
                  }),
                ]
              : [],
        }).pipe(Effect.provide(layerTest), Effect.scoped);
      },
    );

    it.effect("keeps unadvertised default and auto selections agent-controlled", () =>
      Effect.gen(function* () {
        const { configurations } = yield* openWithStoredPicks({
          setup: {
            models: {
              currentModelId: "hermes",
              availableModels: ["hermes", "other"].map((modelId) => ({ modelId, name: modelId })),
            },
          },
          storedModel: "default",
          turnModels: ["auto", "default", "other", "default", "auto", "default", "auto"],
          pickFrames: [
            ...prompt(),
            ...prompt(),
            ...setModel("other"),
            ...prompt(
              configOptionUpdate([
                {
                  ...modelOption("live-model", "other"),
                  options: [{ value: "other", name: "Other" }],
                },
              ]),
            ),
            ...prompt(),
            ...prompt(),
            ...prompt(
              configOptionUpdate([
                {
                  ...modelOption("replacement-model", "other", true),
                  options: [
                    {
                      group: "models",
                      name: "Models",
                      options: [{ value: "other", name: "Other" }],
                    },
                  ],
                },
              ]),
            ),
            ...prompt(),
          ],
        });
        assert.deepEqual(
          configurations.map((configuration) => configuration?.currentModelId),
          ["hermes", "hermes", "hermes", "other", "other", "other", "other", "other"],
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );
  });

  it.effect("offers client terminals to Devin only and client fs to no registry agent", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = acpMockAgentPath;
      const advertisedCapabilities = Effect.fn("advertisedCapabilities")(function* (
        agentId: string,
      ) {
        let clientCapabilities: unknown;
        const instanceId = ProviderInstanceId.make(`acp-registry-capabilities-${agentId}`);
        const adapter = yield* makeAcpRegistryAdapterV2({
          selfInvocation: yield* resolveSelfInvocation(),
          instanceId,
          settings: yield* decodeAcpRegistryAdapterSettings({ agentId, authMethodId: "test" }),
          environment: {},
          makeRuntime: (input) =>
            Effect.gen(function* () {
              clientCapabilities = input.clientCapabilities;
              const { processEnvironment: _processEnvironment, ...runtimeInput } = input;
              const context = yield* Layer.build(
                AcpSessionRuntime.layer({
                  ...runtimeInput,
                  spawn: {
                    command: process.execPath,
                    args: [mockAgentPath],
                    cwd: input.cwd,
                    env: { T3_ACP_SESSION_LIFECYCLE: "1" },
                  },
                  authMethodId: "test",
                }).pipe(
                  Layer.provide(
                    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
                  ),
                ),
              );
              return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                Effect.provide(context),
              );
            }),
        }).pipe(Effect.provide(layerInjectedRuntimeCatalog));
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        yield* adapter.openSession({
          threadId: ThreadId.make(`thread-acp-registry-capabilities-${agentId}`),
          providerSessionId: ProviderSessionId.make(`provider-session-capabilities-${agentId}`),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy,
        });
        return clientCapabilities;
      });

      assert.deepInclude(yield* advertisedCapabilities("devin"), {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: true,
      });
      assert.deepInclude(yield* advertisedCapabilities("gemini"), {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("opens a real ACP child process resolved from registry configuration", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const mockAgentPath = acpMockAgentPath;
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir: host.paths.providerStatusCacheDir,
        toolsDir: host.paths.baseDir + "/tools",
        registryUrl,
      });
      const settings = yield* decodeAcpRegistryAdapterSettings({
        agentId: "fixture-agent",
        commandPath: process.execPath,
        authMethodId: "test",
      });
      let startupActive = false;
      let startupCount = 0;
      const instanceId = ProviderInstanceId.make("acp-registry-fixture");
      const commandsPublished = yield* Deferred.make<{
        readonly instanceId: ProviderInstanceId;
        readonly commands: AcpRegistryAvailableCommands;
      }>();
      const configurationPublished = yield* Deferred.make<AcpRegistryLiveConfiguration>();
      const adapter = yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId,
        settings,
        environment: {
          T3_ACP_SESSION_LIFECYCLE: "1",
          T3_ACP_COMMAND_ADVERTISEMENT_DELAY_MS: "750",
        },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
              withForegroundStartup: (agentId, effect) =>
                Effect.acquireUseRelease(
                  Effect.sync(() => {
                    assert.equal(agentId, "fixture-agent");
                    startupActive = true;
                    startupCount += 1;
                  }),
                  () => effect,
                  () =>
                    Effect.sync(() => {
                      startupActive = false;
                    }),
                ),
              runBackgroundProbe: (_agentId, effect) => effect.pipe(Effect.map(Option.some)),
              withSessionMutation: (effect) => effect,
              clearAvailableCommands: () => Effect.void,
              publishAvailableCommands: (publishedInstanceId, commands) =>
                Deferred.succeed(commandsPublished, {
                  instanceId: publishedInstanceId,
                  commands,
                }).pipe(Effect.asVoid),
              getAvailableCommands: () => Effect.succeed(Option.none()),
              watchAvailableCommands: () => Effect.never,
              clearLiveConfiguration: () => Effect.void,
              publishLiveConfiguration: (_publishedInstanceId, configuration) =>
                Deferred.succeed(configurationPublished, configuration).pipe(Effect.asVoid),
              getLiveConfiguration: () => Effect.succeed(Option.none()),
              watchLiveConfiguration: () => Effect.never,
              requestUrlAuthentication: () => Effect.succeed(false),
              acceptUrlAuthentication: () => Effect.succeed(false),
              getUrlAuthAction: () => Effect.succeed(Option.none()),
              watchUrlAuthAction: () => Effect.never,
            }),
            Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
              resolve: (configuredSettings, cwd, environment) =>
                Effect.sync(() => assert.isTrue(startupActive)).pipe(
                  Effect.andThen(resolver.resolve(configuredSettings, cwd, environment)),
                  Effect.map((resolved) => ({
                    ...resolved,
                    spawn: {
                      ...resolved.spawn,
                      args: [mockAgentPath],
                    },
                  })),
                ),
            }),
          ),
        ),
      );
      const threadId = ThreadId.make("thread-acp-registry-fixture");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-registry-fixture"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });

      assert.equal(runtime.providerSession.driver, "acpRegistry");
      assert.equal(startupCount, 1);
      assert.isFalse(startupActive);
      assert.equal(providerThread.nativeThreadRef?.nativeId, "mock-session-1");
      assert.equal(providerThread.nativeMetadata?.itemIdentityVersion, 2);
      assert.isTrue(runtime.providerSession.capabilities.threads.canReadThreadSnapshot);
      assert.isTrue(runtime.providerSession.capabilities.threads.canForkThread);
      assert.deepEqual(yield* Deferred.await(commandsPublished), {
        instanceId,
        commands: {
          slashCommands: [
            {
              name: "review",
              description: "Review the current changes",
              input: { hint: "focus" },
            },
          ],
          skills: [
            {
              name: "workspace-skill",
              description: "Run the workspace skill",
              path: "acp://skill/workspace-skill",
              scope: "agent",
              enabled: true,
            },
          ],
        },
      });
      const configuration = yield* Deferred.await(configurationPublished);
      assert.equal(configuration.currentModelId, "default");
      assert.deepInclude(configuration.models[0], {
        id: "default",
        name: "Auto",
        description: null,
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
});
