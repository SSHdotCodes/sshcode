// @effect-diagnostics nodeBuiltinImport:off -- The fixture uses a temporary native conversation database.
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it as one } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ChatAttachment,
  ChatFileAttachment,
  CheckpointId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderThreadNativeMetadata,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { formatGenerationRate } from "@t3tools/shared/generationRate";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  makeAntigravityAcpRuntime,
  type AntigravityAcpRuntimeInput,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import { ANTIGRAVITY_FRAMING_NOTE } from "../../provider/acp/AntigravityFramingNote.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import {
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "./AntigravityAdapterV2.ts";
import { ANTIGRAVITY_MEDIA_LIMIT_CODE } from "../../provider/acp/AntigravityProtocol.ts";
import { acpMockAgentPath } from "../../testUtils/acpMockAgent.ts";
import { sideBySide } from "../../testUtils/sideBySide.ts";

const it = sideBySide(one);

const flavor = makeAntigravityAcpAdapterFlavor({
  instanceId: ProviderInstanceId.make("antigravity-test"),
  crypto: undefined as never,
  fileSystem: undefined as never,
  path: undefined as never,
  host: { paths: { stateDir: process.cwd() } } as ProviderHost.ProviderHost["Service"],
  selfInvocation: undefined as never,
  makeRuntime: () => Effect.die("not spawned in this test"),
  withProcess: (_stop, task) => task,
  defaultModel: Effect.succeed(undefined),
});

function permissionRequest(
  toolCallId: string,
  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    options,
    toolCall: { toolCallId, title: "Which branch?" },
  };
}

describe("AntigravityAdapterV2 flavor", () => {
  it("keeps a successful subagent launch running until the parent turn becomes idle", () => {
    const batch = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:4",
      title: "Running start_subagent",
      kind: "other",
      status: "completed",
      data: { rawOutput: "Started two agents." },
    });
    assert.equal(batch?.status, "running");
    assert.equal(batch?.prompt, "Started two agents.");
    assert.isNull(batch?.result);
    assert.isTrue(flavor.subagentsIdleOnTurnCompletion);
  });

  it("extracts Role, Prompt, and Model from agy 1.5 invoke_subagent rawInput", () => {
    const withModel = flavor.extractSubagentUpdate?.({
      toolCallId: "call_subagent_1",
      title: "Run invoke_subagent",
      kind: "other",
      status: "inProgress",
      data: {
        rawInput: {
          Role: "Codebase Researcher",
          Prompt: "Audit Antigravity ACP turn usage",
          TypeName: "research",
          Model: "flash_lite",
        },
      },
    });
    assert.deepInclude(withModel, {
      nativeTaskId: "call_subagent_1",
      title: "Codebase Researcher",
      prompt: "Audit Antigravity ACP turn usage",
      model: "flash_lite",
      status: "running",
    });

    const inherited = flavor.extractSubagentUpdate?.({
      toolCallId: "call_subagent_2",
      title: "Run invoke_subagent",
      kind: "other",
      status: "inProgress",
      data: {
        rawInput: {
          Prompt: "Check the logs",
          TypeName: "research",
          Model: "inherit",
        },
      },
    });
    assert.deepInclude(inherited, {
      nativeTaskId: "call_subagent_2",
      title: "research",
      prompt: "Check the logs",
      model: null,
      inheritParentModel: true,
      status: "running",
    });
    assert.isUndefined(withModel?.inheritParentModel);

    // The image generator runs Google's image model, so it never shows the chat's model.
    const painter = flavor.extractSubagentUpdate?.({
      toolCallId: "call_subagent_3",
      title: "Run invoke_subagent",
      kind: "other",
      status: "inProgress",
      data: {
        rawInput: {
          Role: "Feast Art Generator",
          Prompt: "Paint a feast",
          TypeName: "image-generator",
          Model: "inherit",
        },
      },
    });
    assert.deepInclude(painter, {
      title: "Feast Art Generator",
      model: null,
      nativeType: "image-generator",
    });
    assert.isUndefined(painter?.inheritParentModel);
  });

  it("projects failed swarm launches with their error and leaves swarm status calls alone", () => {
    const launch = {
      toolCallId: "swarm-add",
      title: "Run swarm",
      kind: "other",
      status: "failed",
      detail: "Worker could not start.",
      data: { rawInput: { action: "add", name: "worker", brief: "Count lines" } },
    } as const;
    assert.deepInclude(flavor.extractSubagentUpdate?.(launch), {
      nativeTaskId: launch.toolCallId,
      title: "worker",
      status: "failed",
      result: launch.detail,
    });
    assert.isUndefined(
      flavor.extractSubagentUpdate?.({
        ...launch,
        data: { rawInput: { action: "status" } },
      }),
    );
  });

  it("recognizes native swarm adds by metadata, including unnamed batches and excluding MCP", () => {
    const tool = {
      toolCallId: "call-batch",
      title: "Assign workers",
      status: "completed",
      kind: "other",
      data: {
        meta: { antigravity: { swarm: { tool: "swarm", action: "add" } } },
        rawInput: { n: 1_000_000_000, brief: "Review", tasks: ["First", "Second"] },
      },
    } as const;
    assert.deepInclude(flavor.extractSubagentUpdate?.(tool), {
      nativeTaskId: tool.toolCallId,
      status: "running",
      prompt: "Review\n\nFirst\n\nSecond",
    });
    assert.isUndefined(
      flavor.extractSubagentUpdate?.({
        ...tool,
        title: "Run swarm",
        data: { ...tool.data, meta: { ...tool.data.meta, is_mcp_tool_call: true } },
      }),
    );
    assert.isUndefined(
      flavor.extractSubagentUpdate?.({
        ...tool,
        title: "Run swarm",
        data: {
          meta: { antigravity: { swarm: { tool: "swarm", action: "status" } } },
          rawInput: { action: "add", name: "wrong" },
        },
      }),
    );
  });

  it("trusts a swarm add result's conversation and actual model", () => {
    const launch = flavor.extractSubagentUpdate?.({
      toolCallId: "call-1",
      title: "Run swarm",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { action: "add", name: "reviewer", model: "inherit" },
        rawOutput: { conversation_id: "worker_123", model: "reported-model" },
      },
    });
    assert.deepInclude(launch, { childSessionId: "worker_123", model: "reported-model" });
  });

  it("maps runtime modes to the agent's native permission modes", () => {
    const mode = (runtimeMode: "approval-required" | "auto-accept-edits" | "full-access") =>
      flavor.sessionModeForPolicy?.(
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode,
          interactionMode: "default",
          cwd: "/workspace",
        }),
      );
    assert.equal(mode("approval-required"), "default");
    assert.equal(mode("auto-accept-edits"), "auto_edit");
    assert.equal(mode("full-access"), "yolo");
  });

  it("routes interaction_* permission requests to the question card", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_1", [
        { optionId: "main", name: "main", kind: "allow_once" },
        { optionId: "dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.isDefined(question);
    assert.deepEqual(
      question?.question.options.map((option) => option.label),
      ["main", "dev"],
    );
    assert.deepEqual(question?.respond({ interaction_1: "dev" }), {
      outcome: { outcome: "selected", optionId: "dev" },
    });
    assert.isUndefined(question?.respond({ interaction_1: "nope" }));
    assert.isUndefined(
      flavor.extractPermissionQuestion?.(
        permissionRequest("tool_1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
      ),
    );
  });

  it("advertises only the approval decisions the request can honor", () => {
    const options = flavor.approvalOptions?.(
      permissionRequest("tool_1", [
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ]),
    );
    assert.deepEqual(
      options?.map((option) => option.decision),
      ["accept", "decline", "cancel"],
    );
  });
});

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

describe("Antigravity assistant turn framing", () => {
  const reply = `${"Checked the synthetic project and collected results. ".repeat(20)}Done.  `;
  const invented = [
    "<USER_REQUEST>\n",
    // The real incident's size: about 3.7 KB between the two wrapper lines.
    `Synthetic report from a subagent.\n${"The sample check completed successfully.\n".repeat(90)}`,
    "</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 12:01:37 PM.\n</ADDITIONAL_METADATA>\n",
    "<USER_REQUEST>\nGreat\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 12:01:38 PM.\n</ADDITIONAL_METADATA>",
  ].join("");
  const chunks = [`${reply}\n\n<USER_`, invented.slice(6, 880), invented.slice(880)];
  const notice =
    "Gemini Test Low started writing a message as if it had arrived from you or a subagent. SSHCode cut the reply there; no such message was received.";

  it.effect.each(["1.5.20", "0.0.0", "generic ACP", "instruction recitation"])(
    "projects the synthetic live and replayed replies (%s)",
    (version) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const crypto = yield* Crypto.Crypto;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "agy-framing-fixture-",
        });
        const requestLog = path.join(directory, "requests.jsonl");
        const mockAgentPath = acpMockAgentPath;
        const instanceId = ProviderInstanceId.make("framing-test");
        const threadId = ThreadId.make("thread-framing-test");
        const generic = version === "generic ACP";
        const recitation = version === "instruction recitation";
        const modelSelection = { instanceId, model: "gemini-test-low" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: directory,
        });
        const selfInvocation = yield* resolveSelfInvocation();

        const open = (ordinal: number, previous?: OrchestrationV2ProviderThread) =>
          Effect.gen(function* () {
            const makeRuntime = (
              input: Omit<AntigravityAcpRuntimeInput, "childProcessSpawner" | "spawn">,
            ) =>
              makeAntigravityAcpRuntime({
                ...input,
                childProcessSpawner,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: directory,
                  env: {
                    T3_ACP_ANTIGRAVITY: "1",
                    T3_ACP_AGENT_VERSION: generic || recitation ? "1.5.20" : version,
                    T3_ACP_REQUEST_LOG_PATH: requestLog,
                    ...(ordinal === 1
                      ? { T3_ACP_PROMPT_RESPONSE_CHUNKS: JSON.stringify(chunks) }
                      : {}),
                    ...(recitation
                      ? {
                          T3_ACP_RECITE_INSTRUCTIONS: "1",
                          T3_ACP_PROMPT_RESPONSE_TEXT: reply,
                        }
                      : {}),
                    ...(ordinal === 2
                      ? {
                          T3_ACP_EMIT_LOAD_REPLAY: "1",
                          T3_ACP_REPLAY_RESPONSE_CHUNKS: JSON.stringify(chunks),
                        }
                      : {}),
                  },
                },
              }).pipe(Effect.provideService(Crypto.Crypto, crypto));
            const adapter = generic
              ? yield* makeAcpAdapterV2({
                  instanceId,
                  selfInvocation,
                  flavor: {
                    driver: ProviderDriverKind.make("acpRegistry"),
                    capabilities: AcpProviderCapabilitiesV2,
                    makeRuntime,
                  },
                })
              : yield* makeAntigravityAdapterV2({
                  instanceId,
                  selfInvocation,
                  makeRuntime,
                  withProcess: (_stop, task) => task,
                  defaultModel: Effect.undefined,
                });
            const nativeId = previous?.nativeThreadRef?.nativeId;
            const session = yield* adapter.openSession({
              threadId,
              modelSelection,
              runtimePolicy,
              providerSessionId: ProviderSessionId.make(`session-framing-${ordinal}`),
              ...(nativeId == null ? {} : { initialNativeThreadId: nativeId }),
            });
            const providerThread =
              previous ??
              (yield* session.ensureThread({ threadId, modelSelection, runtimePolicy }));
            if (ordinal === 2) {
              const snapshot = yield* session.readThreadSnapshot({ providerThread });
              const replay = snapshot.messages.find((message) => message.role === "assistant");
              assert.strictEqual(replay?.text, reply);
              assert.deepEqual(snapshot.assistantFramingCuts?.get(replay!.id), {
                cutText: invented,
                notice,
              });
            }
            yield* session.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                modelSelection,
                runtimePolicy,
                ordinal,
                now: yield* DateTime.now,
                messageText: `Input ${ordinal}`,
                ...(ordinal === 2
                  ? { messageCreatedBy: "agent", messageCreationSource: "mcp" }
                  : {}),
              }),
            );
            const events = yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            );
            return { events, providerThread };
          }).pipe(Effect.scoped);

        const first = yield* open(1);
        const items = first.events.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        const assistants = items.filter((item) => item.type === "assistant_message");
        const final = assistants.findLast((item) => item.status === "completed");
        const notices = items.filter((item) => item.type === "system_notice");
        if (generic) {
          assert.strictEqual(final?.text, `${reply}\n\n${invented}`);
          assert.isUndefined(final?.cutText);
          assert.isEmpty(notices);
          return;
        }
        if (recitation) {
          // The recitation starts a new item: it is cut at character 0 and keeps its own row.
          const answer = assistants.findLast((item) => item.text === reply);
          assert.isUndefined(answer?.cutText);
          const cut = assistants.findLast((item) => item.cutText !== undefined);
          assert.strictEqual(cut?.text, "");
          assert.isTrue(cut?.cutText?.endsWith("<SYSTEM_MESSAGE>\nInvented result."));
          assert.isFalse(
            assistants.some((item) => item.nativeItemRef?.nativeId?.includes("another-item")),
          );
          assert.lengthOf(notices, 1);
          assert.strictEqual(notices[0]?.message, notice);
          assert.isAbove(notices[0]!.ordinal, cut!.ordinal);
          return;
        }
        assert.strictEqual(final?.text, reply);
        assert.strictEqual(final?.cutText, invented);
        assert.isTrue(assistants.every((item) => !item.text.includes("<USER_")));
        assert.isTrue(
          first.events.every(
            (event) =>
              event.type !== "message.updated" ||
              event.message.role !== "assistant" ||
              !event.message.text.includes("<USER_"),
          ),
        );
        assert.lengthOf(notices, 1);
        assert.strictEqual(notices[0]?.message, notice);
        assert.strictEqual(notices[0]?.ordinal, final!.ordinal + 1);

        yield* open(2, first.providerThread);
        yield* open(3, first.providerThread);
        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { prompt?: ReadonlyArray<{ text?: string }> };
              },
          )
          .filter((request) => request.method === "session/prompt")
          .map((request) => request.params?.prompt?.[0]?.text ?? "");
        assert.lengthOf(wirePrompts, 3);
        assert.isFalse(wirePrompts[0]!.includes(ANTIGRAVITY_FRAMING_NOTE));
        assert.isTrue(wirePrompts[1]!.startsWith(`${ANTIGRAVITY_FRAMING_NOTE}\n\n`));
        assert.isFalse(wirePrompts[2]!.includes(ANTIGRAVITY_FRAMING_NOTE));
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("Antigravity ACP cancellation", () => {
  it.effect.each([false, true])(
    "only reuses a session after native cancellation succeeds (exit=%s)",
    (exitOnCancel) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "antigravity-cancel-" });
        const running = yield* Deferred.make<void>();
        const cancelReceived = yield* Deferred.make<void>();
        const requests: { method: string; payload: unknown }[] = [];
        const runtime = yield* makeAntigravityAcpRuntime({
          childProcessSpawner,
          cwd,
          spawn: {
            command: process.execPath,
            args: [acpMockAgentPath],
            cwd,
            env: {
              HOME: cwd,
              T3_ACP_ANTIGRAVITY: "1",
              T3_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1",
              T3_ACP_EXIT_ON_CANCEL: exitOnCancel ? "1" : "0",
            },
          },
          requestLogger: (event) =>
            Effect.sync(() => {
              if (event.status === "started")
                requests.push({ method: event.method, payload: event.payload });
            }),
          protocolLogging: {
            logIncoming: true,
            logger: (event) =>
              Effect.gen(function* () {
                if (event.direction !== "incoming" || typeof event.payload !== "string") return;
                if (event.payload.includes("native-cancel-tool"))
                  yield* Deferred.succeed(running, undefined);
                if (event.payload.includes("native-cancel-received"))
                  yield* Deferred.succeed(cancelReceived, undefined);
              }),
          },
        });
        const started = yield* runtime.start();
        yield* runtime.getEvents().pipe(
          Stream.runForEach((event) =>
            event._tag === "EventStreamBarrier"
              ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        const first = yield* runtime
          .prompt({ prompt: [{ type: "text", text: "original" }] })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(running);
        const cancel = yield* runtime.cancel.pipe(Effect.forkScoped);
        if (exitOnCancel) {
          assert.isTrue(Exit.isFailure(yield* Fiber.await(cancel)));
          assert.isTrue(Exit.isFailure(yield* Fiber.await(first)));
        } else {
          yield* Deferred.await(cancelReceived);
          assert.equal(requests.filter((request) => request.method === "session/prompt").length, 1);
          yield* runtime.request("_test/finish-cancel", {});
          yield* Fiber.join(cancel);
          assert.equal((yield* Fiber.join(first)).stopReason, "cancelled");
          assert.equal(
            (yield* runtime.prompt({ prompt: [{ type: "text", text: "new direction" }] }))
              .stopReason,
            "end_turn",
          );
        }
        assert.equal(requests.filter((request) => request.method === "initialize").length, 1);
        assert.equal(requests.filter((request) => request.method === "session/new").length, 1);
        const prompts = requests.filter((request) => request.method === "session/prompt");
        assert.lengthOf(prompts, exitOnCancel ? 1 : 2);
        assert.isTrue(
          prompts.every(
            (request) => (request.payload as { sessionId: string }).sessionId === started.sessionId,
          ),
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const mockAgentPath = acpMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      // effect-acp keeps the last handler registered per method; so does this.
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
      const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-log-" });
      const requestLog = path.join(logs, "requests.ndjson");
      const crypto = yield* Crypto.Crypto;
      const instanceId = ProviderInstanceId.make("antigravity-containment-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_REQUEST_LOG_PATH: requestLog },
            },
          }).pipe(
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              handleWriteTextFile: (handler) =>
                Effect.sync(() => {
                  writeTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        // @effect-diagnostics-next-line effectSucceedWithVoid:off - This optional result requires undefined, not the wider void type.
        defaultModel: Effect.succeed(undefined),
      });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-outside-",
      });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const threadId = ThreadId.make("thread-antigravity-containment");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-containment"),
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      const initialize = (yield* fileSystem.readFileString(requestLog))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              method?: string;
              params?: { clientCapabilities?: { fs?: unknown }; clientInfo?: { name?: string } };
            },
        )
        .find((request) => request.method === "initialize");
      assert.deepEqual(initialize?.params?.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: false,
      });
      assert.equal(initialize?.params?.clientInfo?.name, "zed");
      assert.isUndefined(writeTextFile);
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file reads");
      }
      const context = (method: string) => ({ requestId: `test-${method}`, method });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");
      const pasted = yield* readTextFile(
        { sessionId: "mock-session-1", path: attachment },
        context("fs/read_text_file"),
      );
      assert.equal(pasted.content, "pasted");
      yield* fileSystem.writeFileString(insidePath, "\uFEFFfirst\né中🙂\nlast");
      const sliced = yield* readTextFile(
        { sessionId: "mock-session-1", path: insidePath, line: 2, limit: 1 },
        context("fs/read_text_file"),
      );
      assert.equal(sliced.content, "é中🙂");
      yield* fileSystem.writeFileString(insidePath, "inside");
      for (const [name, bytes] of [
        ["image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["data.bin", new Uint8Array([0x61, 0, 0x62])],
      ] as const) {
        const binaryPath = path.join(workspace, name);
        yield* fileSystem.writeFile(binaryPath, bytes);
        const binaryRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: binaryPath },
          context("fs/read_text_file"),
        ).pipe(Effect.flip);
        assert.propertyVal(binaryRead, "code", -32602, `${name} is refused as binary`);
      }

      const outsideRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: outsideFile },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outsideRead));
      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      const linkedRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: linkPath },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(linkedRead), "a read through an escaping symlink is denied");
      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      const viaInsideLink = yield* readTextFile(
        { sessionId: "mock-session-1", path: insideLink },
        context("fs/read_text_file"),
      );
      assert.equal(viaInsideLink.content, "inside");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* Crypto.Crypto;
      const mockAgentPath = acpMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
      const host = yield* ProviderHost.ProviderHost;
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = resolveAttachmentPath({
        attachmentsDir: host.paths.attachmentsDir,
        attachment: document,
      })!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-workspace-change-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              prompt: (request) =>
                Deferred.succeed(promptReceived, request).pipe(
                  Effect.andThen(runtime.prompt(request)),
                ),
              start: () =>
                runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    initializeResult: {
                      ...started.initializeResult,
                      agentCapabilities: {
                        ...started.initializeResult.agentCapabilities,
                        promptCapabilities: { image: true, audio: true, embeddedContext: true },
                      },
                    },
                  })),
                ),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.succeed(undefined),
      });
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");
      const policyFor = (cwd: string) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
      const threadId = ThreadId.make("thread-antigravity-workspace-change");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-workspace-change"),
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      // The session opened for A now runs a turn for B.
      const now = yield* DateTime.now;
      yield* session
        .startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project-antigravity-workspace-change"),
            title: "Antigravity workspace change",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: workspaceB,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-antigravity-workspace-change"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-antigravity-workspace-change"),
          rootNodeId: NodeId.make("node-antigravity-workspace-change"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-antigravity-workspace-change"),
            text: "read b.txt",
            attachments: [document],
          },
          modelSelection,
          runtimePolicy: policyFor(workspaceB),
        })
        .pipe(Effect.forkScoped);
      yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((block) => block.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
          },
        ],
      );
      assert.include(JSON.stringify(sent.prompt), host.resolveAttachmentPath(document)!);
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      const fromB = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceB, "b.txt") },
        context,
      );
      assert.equal(fromB.content, "from b");
      const fromA = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceA, "a.txt") },
        context,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(fromA), "the previous workspace is no longer readable");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 client file system under restrictive policies", () => {
  it.effect("serves reads through a workspace symlink and leaves writes to native diff tools", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* Crypto.Crypto;
      const mockAgentPath = acpMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const policies = [
        {
          name: "read-only sandbox",
          policy: {
            runtimeMode: "full-access",
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
          },
        },
        { name: "approval-required", policy: { runtimeMode: "approval-required" } },
      ] as const;
      for (const { name, policy } of policies) {
        let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
        let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make(`antigravity-restrictive-${policy.runtimeMode}`);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleReadTextFile: (handler) =>
                  Effect.sync(() => {
                    readTextFile = handler;
                  }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
                handleWriteTextFile: (handler) =>
                  Effect.sync(() => {
                    writeTextFile = handler;
                  }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed(undefined),
        });
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-restrictive-",
        });
        const workspace = path.join(directory, "linked");
        const realWorkspace = path.join(directory, "actual");
        yield* fileSystem.makeDirectory(realWorkspace);
        yield* fileSystem.symlink(realWorkspace, workspace);
        const outside = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-restrictive-outside-",
        });
        yield* fileSystem.writeFileString(path.join(workspace, "existing.ts"), "existing");
        const threadId = ThreadId.make(`thread-antigravity-restrictive-${policy.runtimeMode}`);
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...policy,
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `provider-session-antigravity-restrictive-${policy.runtimeMode}`,
          ),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
        assert.isUndefined(writeTextFile);
        if (readTextFile === undefined) {
          return yield* Effect.die("Antigravity sessions must serve client file requests");
        }
        const context = (method: string) => ({ requestId: `test-${method}`, method });
        const read = yield* readTextFile(
          { sessionId: "mock-session-1", path: path.join(workspace, "existing.ts") },
          context("fs/read_text_file"),
        );
        assert.equal(read.content, "existing", name);
        const outsideRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: path.join(outside, "x.ts") },
          context("fs/read_text_file"),
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(outsideRead), name);
      }
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 html_render pages", () => {
  it.effect("shows the page html_render published when the agent reports only a summary", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const crypto = yield* Crypto.Crypto;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const mockAgentPath = acpMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
      const threadId = ThreadId.make("thread-antigravity-html-render");
      const page = (name: string) => ({
        attachmentId: `${threadId}-${name}-html`,
        title: "Revenue",
        height: 240,
      });
      // Long enough that Antigravity bounds the html the adapter sees.
      const rows = Array.from({ length: 500 }, (_, row) => `<tr><td>Row ${row}</td></tr>`);
      const report = { html: `<table>${rows.join("")}</table>`, title: "Revenue", height: 240 };
      const failed = { ...report, html: "<p>Revenue</p>" };
      const errored = { ...report, html: "<p>Revenue error</p>" };
      const telemetry = {
        html: `<ul>${rows.join("").replaceAll("tr", "li")}</ul>`,
        title: "Telemetry",
        height: 411,
      };
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy_acp_server 1.3/1.4 without a permission prompt: the call is
              // titled "Running <tool>" and completes with the step's summary
              // in place of the MCP result.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    ["published", report],
                    ["unpublished", { ...report, html: "<p>Costs</p>" }],
                    ["failed", failed],
                    ["error", errored],
                  ] as const;
                  for (const [toolCallId, rawInput] of calls) {
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("report"));
                  yield* mcpSessions.recordHtmlRender(threadId, failed, page("failed"));
                  yield* mcpSessions.recordHtmlRender(threadId, errored, page("error"));
                  for (const [toolCallId, status] of [
                    ["unpublished", "completed"],
                    ["failed", "failed"],
                    ["published", "completed"],
                    ["published", "completed"],
                  ] as const) {
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status,
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "error",
                    status: "completed",
                    rawOutput: { result: { isError: true, content: [] } },
                  });
                  for (const [name, rawInput] of [
                    ["failed", failed],
                    ["error", errored],
                  ] as const) {
                    const toolCallId = `${name}-retry`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                    yield* mcpSessions.recordHtmlRender(threadId, rawInput, page(toolCallId));
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: name,
                      status: name === "failed" ? "failed" : "completed",
                      rawOutput:
                        name === "failed"
                          ? "Summary of failed"
                          : { result: { isError: true, content: [] } },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("replacement"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: { htmlRender: page("replacement") },
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: "Summary of published",
                  });
                  // agy 1.5.8 titles the call with its MCP name and completes without any output.
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "agy-1.5.8",
                    title: "Run mcp_t3-code_html_render",
                    kind: "other",
                    status: "in_progress",
                    rawInput: { ...telemetry, toolSummary: "Render telemetry" },
                  });
                  yield* mcpSessions.recordHtmlRender(threadId, telemetry, page("agy-1.5.8"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "agy-1.5.8",
                    status: "completed",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.succeed(undefined),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-html-render"),
          title: "Antigravity html_render",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-html-render"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-html-render"),
        rootNodeId: NodeId.make("node-antigravity-html-render"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-html-render"),
          text: "chart the revenue",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const tool = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        if (event?.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool") {
          return undefined;
        }
        const item = event.turnItem;
        return {
          status: item.status,
          toolName: item.toolName,
          page: htmlRenderFromToolItem(item),
          output: item.output,
        };
      };

      assert.deepEqual(tool("published"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: page("replacement"),
        output: { htmlRender: page("replacement") },
      });
      assert.deepEqual(tool("unpublished"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: "Summary of unpublished",
      });
      assert.deepEqual(tool("failed"), {
        status: "failed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: "Summary of failed",
      });
      assert.deepEqual(tool("error"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: [],
      });
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "published" &&
          event.turnItem.status === "completed"
            ? [htmlRenderFromToolItem(event.turnItem)]
            : [],
        ),
        [page("report"), page("report"), page("replacement"), page("replacement")],
      );
      for (const name of ["failed-retry", "error-retry", "agy-1.5.8"]) {
        assert.deepEqual(tool(name), {
          status: "completed",
          toolName: "t3-code.html_render",
          page: page(name),
          output: { htmlRender: page(name) },
        });
      }
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, report), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, failed), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, errored), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, telemetry), undefined);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

/**
 * A session whose prompt reports one running command and returns end_turn, as agy 1.5.11 does
 * for `run_command` once `WaitMsBeforeAsync` passes. The test sends every later frame.
 */
const openSessionWithRunningCommand = Effect.fn("openSessionWithRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  tool: { readonly kind: "execute" | "other"; readonly title: string } = {
    kind: "execute",
    title: "node fetch_throughput.mjs",
  },
  /** agy 1.5 answers a steered prompt once the next one arrives, which runs to `releaseSteer`. */
  steering?: {
    readonly agentVersion: string;
    readonly keepSupersededPromptOpen?: boolean;
    readonly holdsFirstPrompt: boolean;
    readonly failSteerBeforeDispatch?: boolean;
    /** agy refuses the first steer: its running prompt is waiting for an answer. */
    readonly refuseFirstSteer?: boolean;
    /** Holds that refusal on the wire until `releaseRefusal`. */
    readonly holdRefusal?: boolean;
    readonly wakeSteerOnWire?: boolean;
    readonly cancelUpdates?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly commandStdin?: AcpSessionRuntime.AcpSessionRuntime["Service"]["commandStdin"];
    readonly runtimeMode?: "approval-required";
  },
  childWork?: { readonly directory: string; readonly typeName: string },
  sessionLog?: {
    readonly directory: string;
    /** The instance's own folder, which the app passes before the CLI's. */
    readonly profile?: string;
    readonly onPromptEnd: Effect.Effect<void>;
    readonly resume?: boolean;
    readonly onWaitingForWake?: Effect.Effect<void>;
  },
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const crypto = yield* Crypto.Crypto;
  const mockAgentPath = acpMockAgentPath;
  type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let wire: RuntimeService | undefined;
  let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
  let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    sessionUpdate === undefined
      ? Effect.die("the adapter must handle session updates")
      : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
  const command = {
    toolCallId: "call_fetch",
    ...tool,
    rawInput: tool.kind === "execute" ? { CommandLine: tool.title, ...commandInput } : commandInput,
  } as const;
  let cancels = 0;
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];
  const steered = yield* Deferred.make<void>();
  const settledWithBackgroundWork = yield* Deferred.make<void>();
  const firstPromptReady = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  const steerSent = yield* Deferred.make<void>();
  const refusal = yield* Deferred.make<void>();
  const cancelSent = yield* Deferred.make<void>();
  const acceptedPrompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
  let terminate: AcpAdapterV2RuntimeInput["onTermination"] | undefined;
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const firstOffer =
    yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
  const inactivityChecks = yield* Queue.unbounded<string>();
  const instanceId = ProviderInstanceId.make("antigravity-wake-test");
  const threadId = ThreadId.make("thread-antigravity-wake");
  const reportedCommands = yield* Queue.unbounded<{
    readonly names: ReadonlyArray<string>;
    readonly cwd: string;
  }>();
  const adapter = yield* makeAntigravityAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => void offers.push(request)).pipe(
          Effect.andThen(Deferred.succeed(firstOffer, request)),
          Effect.asVoid,
        ),
    },
    onSessionEvent: (event, cwd) =>
      event._tag === "AvailableCommandsUpdated"
        ? Queue.offer(reportedCommands, {
            names: event.availableCommands.map((entry) => entry.name),
            cwd,
          }).pipe(Effect.asVoid)
        : Effect.void,
    makeRuntime: (input) => {
      terminate = input.onTermination;
      return makeAntigravityAcpRuntime({
        ...input,
        childProcessSpawner,
        spawn: {
          command: process.execPath,
          args: [mockAgentPath],
          cwd: input.cwd,
          env: {
            T3_ACP_ANTIGRAVITY: "1",
            ...(steering === undefined ? {} : { T3_ACP_AGENT_VERSION: steering.agentVersion }),
            ...(steering?.wakeSteerOnWire ? { T3_ACP_ANTIGRAVITY_WAKE_STEER: "1" } : {}),
          },
        },
      }).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.tap((runtime) =>
          Effect.sync(() => {
            wire = runtime;
          }),
        ),
        Effect.map((runtime): RuntimeService => ({
          ...runtime,
          ...(steering?.commandStdin === undefined ? {} : { commandStdin: steering.commandStdin }),
          cancel: Effect.gen(function* () {
            cancels += 1;
            yield* Deferred.succeed(cancelSent, undefined);
            if (steering?.cancelUpdates !== undefined) {
              yield* Effect.forEach(steering.cancelUpdates, send, { discard: true });
              yield* Deferred.succeed(steered, undefined);
            }
            if (steering?.wakeSteerOnWire) yield* runtime.cancel;
          }),
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdate = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          prompt: (payload, promptOptions) =>
            Effect.gen(function* () {
              prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
              if (prompts.length === 2 && promptOptions?.dispatched !== undefined) {
                yield* Deferred.await(promptOptions.dispatched).pipe(
                  Effect.andThen(Deferred.succeed(steerSent, undefined)),
                  Effect.forkDetach,
                );
              }
              if (steering?.wakeSteerOnWire) return yield* runtime.prompt(payload, promptOptions);
              if (prompts.length > 1 && steering?.failSteerBeforeDispatch === true) {
                return yield* new EffectAcpErrors.AcpTransportError({
                  detail: "ACP process exited before prompt dispatch",
                  cause: "exit",
                });
              }
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (prompts.length === 2 && steering?.refuseFirstSteer === true) {
                if (steering.holdRefusal === true) yield* Deferred.await(refusal);
                return yield* new EffectAcpErrors.AcpRequestError({
                  code: -32603,
                  method: "session/prompt",
                  errorMessage:
                    "Can't add this prompt to session mock-session-1: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again",
                });
              }
              acceptedPrompts.push(payload.prompt);
              if (prompts.length > 1) {
                yield* Deferred.succeed(steered, undefined);
                yield* Deferred.await(releaseSteer);
                return { stopReason: "end_turn" as const };
              }
              yield* send(
                childWork === undefined
                  ? { sessionUpdate: "tool_call", ...command, status: "in_progress" }
                  : {
                      sessionUpdate: "tool_call",
                      toolCallId: "call_research",
                      kind: "other",
                      title:
                        childWork.typeName === "swarm-worker" ? "Run swarm" : "Run invoke_subagent",
                      status: "completed",
                      rawInput:
                        childWork.typeName === "swarm-worker"
                          ? { action: "add", name: "research", brief: "Complete the task" }
                          : { TypeName: childWork.typeName, Prompt: "Complete the task" },
                    },
              );
              yield* send({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "I'll render once the fetch finishes." },
              });
              yield* send(usage);
              yield* Deferred.succeed(firstPromptReady, undefined);
              if (sessionLog !== undefined) yield* sessionLog.onPromptEnd;
              if (steering?.keepSupersededPromptOpen) return yield* Effect.never;
              if (steering?.holdsFirstPrompt === true) yield* Deferred.await(steered);
              return { stopReason: "end_turn" as const };
            }),
        })),
      );
    },
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    testHooks: {
      afterPromptSettledWithBackgroundWork: () =>
        Deferred.succeed(settledWithBackgroundWork, undefined).pipe(Effect.asVoid),
      onPromptInactivityCheck: (outcome) =>
        Queue.offer(inactivityChecks, outcome).pipe(Effect.asVoid),
      onDeferredFinalizeScheduled: (delay) =>
        delay === "2 minutes" ? (sessionLog?.onWaitingForWake ?? Effect.void) : Effect.void,
    },
    ...(childWork === undefined && sessionLog === undefined
      ? {}
      : {
          childWorkDirectories: [
            ...(sessionLog?.profile === undefined ? [] : [sessionLog.profile]),
            childWork?.directory ?? sessionLog!.directory,
          ],
        }),
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: steering?.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "gemini-test-low" } as const;
  const session = yield* adapter.openSession({
    threadId,
    ...(sessionLog?.resume ? { initialNativeThreadId: "mock-session-1" } : {}),
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const streamEnded = yield* Deferred.make<void>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.exit,
    Effect.andThen(Deferred.succeed(streamEnded, undefined)),
    Effect.forkScoped,
  );
  const until = (done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  const providerThread = yield* session.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  const startTurn = (ordinal: number, continuation: boolean, wakeText?: string, restart = false) =>
    session.startTurn({
      ...(restart ? { restartContinuationOfRunId: RunId.make("interrupted-source") } : {}),
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-antigravity-wake"),
        title: "Antigravity wake",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-antigravity-wake-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-antigravity-wake-${ordinal}`),
      rootNodeId: NodeId.make(`node-antigravity-wake-${ordinal}`),
      providerThread,
      message: {
        ...(wakeText !== undefined
          ? { createdBy: "agent" as const, creationSource: "server" as const }
          : continuation
            ? { createdBy: "agent" as const, creationSource: "provider" as const }
            : { createdBy: "user" as const, creationSource: "web" as const }),
        messageId: MessageId.make(`message-antigravity-wake-${ordinal}`),
        text: wakeText ?? "chart the throughput",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });

  return {
    session,
    providerThread,
    acceptedPrompts,
    command,
    usage,
    offers,
    inactivityChecks,
    awaitOffer: Deferred.await(firstOffer),
    mockRequest: (method: string, payload: unknown = {}) =>
      wire === undefined
        ? Effect.die("the mock runtime must be opened")
        : wire.request(method, payload),
    drainEvents: Queue.clear(events),
    send,
    finishFirstPrompt: Deferred.succeed(steered, undefined),
    awaitBackgroundHold: Deferred.await(settledWithBackgroundWork),
    awaitFirstPrompt: Deferred.await(firstPromptReady),
    startTurn,
    until,
    throughTerminal: until((event) => event.type === "turn.terminal"),
    // The reply before end_turn closes when the prompt settles, held open or not.
    throughPromptSettled: until(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.runId !== null &&
        event.turnItem.status === "completed",
    ),
    requestPermission: (...args: Parameters<NonNullable<typeof requestPermission>>) =>
      requestPermission === undefined
        ? Effect.die("the adapter must handle permission requests")
        : requestPermission(...args),
    cancels: () => cancels,
    reportedCommands,
    prompts,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
    /** The steer's `session/prompt` is on the wire. */
    awaitSteerSent: Deferred.await(steerSent),
    releaseRefusal: Deferred.succeed(refusal, undefined),
    awaitCancel: Deferred.await(cancelSent),
    /** Every event the session sent before its stream ended. */
    restAfterStreamEnds: Deferred.await(streamEnded).pipe(Effect.andThen(Queue.clear(events))),
    runtimeDies: Effect.suspend(
      () =>
        terminate?.(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        ) ?? Effect.die("the adapter must watch its runtime"),
    ),
  };
});

describe("Antigravity command stdin recovery", () => {
  const wait = {
    pid: 21,
    key: "pid:21:blocked-on-stdin",
    lineage: [],
    evidence: { target: "pipe:[42]", cpu: ["0", "0"] },
  };

  it.effect(
    "interrupts a confirmed foreground read and sends one note after the command ends",
    () =>
      Effect.gen(function* () {
        const signals: string[] = [];
        const opened = yield* openSessionWithRunningCommand(
          { IsDaemon: false, CommandLine: "modal app stop fixture" },
          undefined,
          {
            agentVersion: "1.5.26",
            holdsFirstPrompt: true,
            commandStdin: {
              sample: () => wait,
              signal: (_command, _wait, signal) => {
                signals.push(signal);
                return true;
              },
            },
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.awaitFirstPrompt;
        yield* TestClock.adjust("149 seconds");
        assert.deepEqual(signals, []);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(signals, ["SIGINT"]);
        assert.lengthOf(opened.acceptedPrompts, 1, "the blocked command still owns the prompt");
        yield* TestClock.adjust("3 seconds");
        assert.deepEqual(signals, ["SIGINT", "SIGTERM"]);
        const completed = {
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "failed",
        } as const;
        yield* opened.send(completed);
        yield* opened.awaitSteerSent;
        const notice = (yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice" &&
            event.turnItem.title === "Ended a command that was waiting for input",
        )).at(-1);
        assert.isDefined(notice);
        assert.deepEqual(opened.prompts[1]?.prompt, [
          {
            type: "text",
            text: "Your command `modal app stop fixture` was waiting for keyboard input (it looked like a confirmation prompt) and was ended after 2 min. Rerun it non-interactively (for example with --yes / -y, or with input piped in).",
          },
        ]);
        yield* opened.send(completed);
        yield* opened.releaseSteer;
        const rest = yield* opened.throughTerminal;
        assert.lengthOf(opened.acceptedPrompts, 2);
        assert.isFalse(
          rest.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
          ),
        );
        assert.equal(opened.cancels(), 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("does not sample a daemon even when agy leaves its command running", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({ IsDaemon: true }, undefined, {
        agentVersion: "1.5.26",
        holdsFirstPrompt: true,
        commandStdin: {
          sample: () => assert.fail("a daemon must never be sampled"),
          signal: () => assert.fail("a daemon must never be signaled"),
        },
      });
      yield* opened.startTurn(1, false);
      yield* opened.awaitFirstPrompt;
      yield* TestClock.adjust("5 minutes");
      assert.lengthOf(opened.prompts, 1);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("Antigravity assistant turn framing runaway", () => {
  const metadata =
    "</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 12:01:37 PM.\n</ADDITIONAL_METADATA>\n";
  // Two wrapper lines confirm the cut inside the first reply.
  const opening = "<USER_REQUEST>\nFabricated request\n</USER_REQUEST>\n";
  const visible = "The actual check is still running.";

  const openCut = Effect.gen(function* () {
    const opened = yield* openSessionWithRunningCommand({ IsDaemon: false }, undefined, {
      agentVersion: "1.5.20",
      holdsFirstPrompt: true,
      cancelUpdates: [],
    });
    yield* opened.startTurn(1, false);
    yield* opened.awaitFirstPrompt;
    const chunk = (messageId: string, text: string) =>
      opened.send({
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: { type: "text", text },
      });
    const thought = (text: string) =>
      opened.send({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
    // A distinct reasoning item closes the normal mock preamble.
    yield* thought("Checking the fixture.");
    yield* chunk("first-reply", `${visible}\n\n${opening}`);
    return { opened, chunk, thought };
  });

  const expectStoppedOnce = Effect.fnUntraced(function* (
    opened: Effect.Success<typeof openCut>["opened"],
    cutText: string,
  ) {
    const events = yield* opened.throughTerminal;
    const terminal = events.at(-1);
    assert.strictEqual(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
    assert.strictEqual(opened.cancels(), 1);
    const items = events.flatMap((event) =>
      event.type === "turn_item.updated" ? [event.turnItem] : [],
    );
    const notices = items.filter((item) => item.type === "system_notice");
    assert.strictEqual(new Set(notices.map((item) => item.id)).size, 1);
    assert.isTrue(notices.at(-1)?.message.endsWith("It kept going, so SSHCode stopped the turn."));
    const answer = items.findLast(
      (item) => item.type === "assistant_message" && item.text === visible,
    );
    assert.strictEqual(answer?.type === "assistant_message" && answer.cutText, cutText);
    assert.isFalse(
      items.some(
        (item) =>
          (item.type === "assistant_message" &&
            item.nativeItemRef?.nativeId?.includes("fabricated-second-item")) ||
          (item.type === "reasoning" && item.text.includes("fabricated")),
      ),
    );
  });

  it.effect("stops once after more than 4,000 suppressed characters", () =>
    Effect.gen(function* () {
      const { opened, chunk } = yield* openCut;
      const loop = metadata.repeat(165);
      const beforeStop = 4000 - opening.length;
      for (let offset = 0; offset < beforeStop; offset += metadata.length) {
        yield* chunk(
          "fabricated-second-item",
          loop.slice(offset, Math.min(offset + metadata.length, beforeStop)),
        );
      }
      assert.strictEqual(opened.cancels(), 0);
      yield* chunk("fabricated-second-item", loop.slice(beforeStop, beforeStop + 1));
      yield* expectStoppedOnce(opened, opening + loop.slice(0, beforeStop + 1));
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("stops once when suppressed output keeps arriving for 20 seconds", () =>
    Effect.gen(function* () {
      const { opened, chunk, thought } = yield* openCut;
      // Gaps up to 5 s still count as continuous; thinking counts as output too.
      for (const step of [0, 1, 2, 3]) {
        yield* TestClock.adjust("4 seconds");
        if (step % 2 === 0) yield* chunk("fabricated-second-item", metadata);
        else yield* thought("Thinking about the fabricated request.");
      }
      yield* TestClock.adjust("3999 millis");
      yield* chunk("fabricated-second-item", metadata);
      assert.strictEqual(opened.cancels(), 0);
      yield* TestClock.adjust("1 millis");
      yield* chunk("fabricated-second-item", metadata);
      yield* expectStoppedOnce(opened, opening + metadata.repeat(4));
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("never stops when nothing, or only a pause-broken trickle, follows the cut", () =>
    Effect.gen(function* () {
      const { opened, chunk } = yield* openCut;
      // The reply was cut: its notice is out.
      yield* opened.until(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
      );
      yield* TestClock.adjust("60 seconds");
      assert.strictEqual(opened.cancels(), 0);
      // Each pause over 5 s restarts the 20-second count.
      for (let step = 0; step < 6; step++) {
        yield* TestClock.adjust("6 seconds");
        yield* chunk("fabricated-second-item", metadata);
      }
      assert.strictEqual(opened.cancels(), 0);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("Antigravity assistant turn framing replies, notes and instructions", () => {
  const opening = "<USER_REQUEST>\nFabricated request\n</USER_REQUEST>\n";
  const visible = "The actual check is still running.";

  it.effect("a steer after a cut starts a clean reply and never trips Stop", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({ IsDaemon: false }, undefined, {
        agentVersion: "1.5.20",
        holdsFirstPrompt: true,
        cancelUpdates: [],
      });
      yield* opened.startTurn(1, false);
      yield* opened.awaitFirstPrompt;
      const started = yield* opened.until((event) => event.type === "provider_turn.updated");
      const providerTurnId = started.findLast((event) => event.type === "provider_turn.updated")!
        .providerTurn.id;
      const chunk = (messageId: string, text: string) =>
        opened.send({
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text },
        });
      yield* opened.send({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Checking the fixture." },
      });
      yield* chunk("first-reply", `${visible}\n\n${opening}`);
      yield* opened.send(opened.usage);
      // The turn waits quietly on background work.
      yield* TestClock.adjust("21 seconds");
      assert.strictEqual(opened.cancels(), 0);

      yield* opened.session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread: opened.providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer-after-cut"),
          text: "What is the status now?",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* chunk("steered-reply", "Here is the real status update after your steer.");
      yield* TestClock.adjust("21 seconds");
      yield* chunk("steered-reply", " Still checking.");
      yield* opened.send(opened.usage);
      yield* opened.releaseSteer;

      const events = yield* opened.throughTerminal;
      const terminal = events.at(-1);
      assert.strictEqual(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.strictEqual(opened.cancels(), 0);
      const assistants = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem]
          : [],
      );
      const steered = assistants.findLast((item) => item.text.startsWith("Here is the real"));
      assert.strictEqual(
        steered?.text,
        "Here is the real status update after your steer. Still checking.",
      );
      assert.isUndefined(steered?.cutText);
      // The reply before the steer was cut, once.
      const cut = assistants.findLast((item) => item.text === visible);
      assert.strictEqual(cut?.cutText, opening);
      assert.lengthOf(
        new Set(
          events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
              ? [event.turnItem.id]
              : [],
          ),
        ),
        1,
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("releases a held wrapper line after 15 seconds, unchanged", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({ IsDaemon: false }, undefined, {
        agentVersion: "1.5.20",
        holdsFirstPrompt: true,
        cancelUpdates: [],
      });
      yield* opened.startTurn(1, false);
      yield* opened.awaitFirstPrompt;
      yield* opened.send({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Checking the fixture." },
      });
      const text = `${visible}\n\n<USER_REQUEST>\nis the tag agy wraps prompts in.`;
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        messageId: "first-reply",
        content: { type: "text", text },
      });
      // Shown up to the wrapper line, which is held.
      const held = yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text.startsWith(visible),
      );
      const first = held.findLast((event) => event.type === "turn_item.updated");
      assert.strictEqual(
        first?.type === "turn_item.updated" &&
          first.turnItem.type === "assistant_message" &&
          first.turnItem.text,
        `${visible}\n\n`,
      );
      yield* TestClock.adjust("15 seconds");
      const released = yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === text,
      );
      assert.isFalse(
        released.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        ),
      );
      assert.strictEqual(opened.cancels(), 0);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "a refusal through the note wrapper records no instructions and leaves the note pending",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const crypto = yield* Crypto.Crypto;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "agy-framing-record-",
        });
        const requestLog = path.join(directory, "requests.jsonl");
        const mockAgentPath = acpMockAgentPath;
        const instanceId = ProviderInstanceId.make("framing-record-test");
        const threadId = ThreadId.make("thread-framing-record-test");
        const modelSelection = { instanceId, model: "gemini-test-low" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: directory,
        });
        const selfInvocation = yield* resolveSelfInvocation();
        const fabricated = "Checked.\n\n<USER_REQUEST>\nFake\n</USER_REQUEST>\n";
        const recordOf = (thread: OrchestrationV2ProviderThread | undefined) =>
          thread?.nativeMetadata?.acpInstructions?.blocks;

        const attach = (env: Record<string, string>, previous?: OrchestrationV2ProviderThread) =>
          Effect.gen(function* () {
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              selfInvocation,
              withProcess: (_stop, task) => task,
              defaultModel: Effect.undefined,
              makeRuntime: (input) =>
                makeAntigravityAcpRuntime({
                  ...input,
                  childProcessSpawner,
                  spawn: {
                    command: process.execPath,
                    args: [mockAgentPath],
                    cwd: directory,
                    env: {
                      T3_ACP_ANTIGRAVITY: "1",
                      T3_ACP_AGENT_VERSION: "1.5.20",
                      T3_ACP_REQUEST_LOG_PATH: requestLog,
                      ...env,
                    },
                  },
                }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
            });
            const nativeId = previous?.nativeThreadRef?.nativeId;
            const session = yield* adapter.openSession({
              threadId,
              modelSelection,
              runtimePolicy,
              providerSessionId: ProviderSessionId.make(`session-record-${Object.keys(env)}`),
              ...(nativeId == null ? {} : { initialNativeThreadId: nativeId }),
            });
            const providerThread =
              previous ??
              (yield* session.ensureThread({ threadId, modelSelection, runtimePolicy }));
            let ordinal = 0;
            const turn = (thread: OrchestrationV2ProviderThread, messageText: string) =>
              Effect.gen(function* () {
                yield* session.startTurn(
                  makeTurnInput({
                    threadId,
                    providerThread: thread,
                    instanceId,
                    modelSelection,
                    runtimePolicy,
                    ordinal: ++ordinal,
                    now: yield* DateTime.now,
                    messageText,
                  }),
                );
                return yield* session.events.pipe(
                  Stream.takeUntil((event) => event.type === "turn.terminal"),
                  Stream.runCollect,
                );
              });
            return { providerThread, turn };
          });
        const lastThread = (events: ReadonlyArray<{ readonly type: string }>) =>
          (
            events.findLast((event) => event.type === "provider_thread.updated") as
              | { readonly providerThread: OrchestrationV2ProviderThread }
              | undefined
          )?.providerThread;

        // Turn 1 is cut, leaving the correction pending; its blocks are recorded.
        const first = yield* attach({
          T3_ACP_PROMPT_RESPONSE_CHUNKS: JSON.stringify([fabricated]),
        });
        const firstEvents = yield* first.turn(first.providerThread, "Input 1");
        const recorded = lastThread(firstEvents);
        assert.isDefined(recordOf(recorded));

        // A runtime that lost the record resends every block, with the correction, and the
        // agent refuses: nothing is recorded and the correction stays pending.
        const forgotten = { ...recorded!, nativeMetadata: {} };
        const refusing = yield* attach({ T3_ACP_REFUSE_PROMPT_ORDINALS: "1" }, forgotten);
        const refusedEvents = yield* refusing.turn(forgotten, "Input 2");
        const recordWrites = refusedEvents.filter(
          (event) => event.type === "provider_thread.updated" && recordOf(event.providerThread),
        );
        assert.lengthOf(recordWrites, 0);
        assert.isUndefined(recordOf(lastThread(refusedEvents)));
        const afterRefusal = lastThread(refusedEvents) ?? forgotten;
        yield* refusing.turn(afterRefusal, "Input 3");
        yield* refusing.turn(afterRefusal, "Input 4");

        const prompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { prompt?: ReadonlyArray<{ text?: string }> };
              },
          )
          .filter((request) => request.method === "session/prompt")
          .map((request) => request.params?.prompt?.[0]?.text ?? "");
        assert.lengthOf(prompts, 4);
        assert.isFalse(prompts[0]!.includes(ANTIGRAVITY_FRAMING_NOTE));
        for (const refusedOrRetried of [prompts[1]!, prompts[2]!]) {
          assert.isTrue(refusedOrRetried.startsWith(`${ANTIGRAVITY_FRAMING_NOTE}\n\n`));
          // Undone, so the retry resends the blocks too.
          assert.include(refusedOrRetried, "<t3_code_instructions>");
        }
        assert.isFalse(prompts[3]!.includes(ANTIGRAVITY_FRAMING_NOTE));
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each(["adopted", "recorded as delivered"] as const)(
    "a %s conversation, sent no instructions, still cuts a recitation of the current ones",
    (baseline) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("framing-adopted-test");
        const threadId = ThreadId.make("thread-framing-adopted");
        const modelSelection = { instanceId, model: "gemini-test-low" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const { t3AcpInstructionDigests, t3AcpInstructionState } = yield* Effect.promise(
          () => import("@t3tools/provider-core/server/orchestrationInstructions"),
        );
        const instructionState = t3AcpInstructionState({
          runtimeHarness: "Antigravity",
          threadId,
          isSubagent: false,
          interactionMode: "default",
          hasT3Mcp: false,
          subagentsEnabled: false,
        });
        const expectedInstructions = Object.values(instructionState.blocks!)
          .filter((value) => value.length > 0)
          .join("\n\n");
        const recitation = expectedInstructions.slice(0, 420);
        assert.isAtLeast(recitation.length, 320);

        const sessionId = "adopted-session-1";
        const sentPrompts: string[] = [];
        const modelConfigOptions = [
          {
            id: "model",
            name: "Model",
            type: "select" as const,
            currentValue: "gemini-test-low",
            options: [{ value: "gemini-test-low", name: "Gemini Test Low" }],
          },
        ];
        let onUpdate: ((n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: () =>
            Effect.succeed({
              processContainment: "none",
              initialize: () => Effect.void,
              authenticate: () => Effect.void,
              start: () =>
                Effect.succeed({
                  sessionId,
                  initializeResult: {
                    protocolVersion: 1,
                    agentInfo: { name: "agy", version: "1.5.20" },
                    agentCapabilities: { loadSession: true },
                  },
                  sessionSetupResult: {
                    configOptions: modelConfigOptions,
                    models: {
                      currentModelId: "gemini-test-low",
                      availableModels: [{ modelId: "gemini-test-low", name: "Gemini Test Low" }],
                    },
                  },
                }),
              loadSession: () => Effect.die("unused"),
              resumeSession: () =>
                Effect.succeed({
                  sessionId,
                  initializeResult: {
                    protocolVersion: 1,
                    agentInfo: { name: "agy", version: "1.5.20" },
                    agentCapabilities: { loadSession: true },
                  },
                  sessionSetupResult: {
                    configOptions: modelConfigOptions,
                    models: {
                      currentModelId: "gemini-test-low",
                      availableModels: [{ modelId: "gemini-test-low", name: "Gemini Test Low" }],
                    },
                  },
                }),
              setMode: () => Effect.void,
              setModel: () => Effect.void,
              setConfigOption: () => Effect.succeed({ configOptions: modelConfigOptions }),
              prompt: (payload: { readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock> }) =>
                Effect.gen(function* () {
                  sentPrompts.push(
                    payload.prompt.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n"),
                  );
                  yield* (
                    onUpdate?.({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        messageId: "m1",
                        content: { type: "text", text: `Done.\n\n${recitation}` },
                      },
                    }) ?? Effect.void
                  );
                  return { stopReason: "end_turn" as const };
                }),
              cancel: Effect.void,
              getEvents: () => Stream.empty,
              drainEvents: Effect.void,
              getModeState: Effect.succeed(null),
              getConfigOptions: Effect.succeed(modelConfigOptions),
              handleRequestPermission: () => Effect.void,
              handleElicitation: () => Effect.void,
              handleMcpConnect: () => Effect.void,
              handleMcpMessage: () => Effect.void,
              handleMcpDisconnect: () => Effect.void,
              handleMcpNotification: () => Effect.void,
              handleReadTextFile: () => Effect.void,
              handleWriteTextFile: () => Effect.void,
              handleCreateTerminal: () => Effect.void,
              handleTerminalOutput: () => Effect.void,
              handleTerminalWaitForExit: () => Effect.void,
              handleTerminalKill: () => Effect.void,
              handleTerminalRelease: () => Effect.void,
              handleSessionUpdate: (
                handler: (n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
              ) =>
                Effect.sync(() => {
                  onUpdate = handler;
                }),
              handleElicitationComplete: () => Effect.void,
              handleUnknownExtRequest: () => Effect.void,
              handleUnknownExtNotification: () => Effect.void,
              handleExtRequest: () => Effect.void,
              handleExtNotification: () => Effect.void,
              close: Effect.void,
            } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]),
        });
        const session = yield* adapter.openSession({
          threadId,
          modelSelection,
          runtimePolicy,
          providerSessionId: ProviderSessionId.make("session-adopted-1"),
          initialNativeThreadId: sessionId,
        });
        const preCutoff = DateTime.makeUnsafe("2026-11-28T00:00:00Z");
        const providerThread: OrchestrationV2ProviderThread = {
          ...(yield* session.ensureThread({ threadId, modelSelection, runtimePolicy })),
          nativeThreadRef: {
            driver: ProviderDriverKind.make("antigravity"),
            nativeId: sessionId,
            strength: "strong",
          },
          createdAt: preCutoff,
          // Either no record (adopted), or one saying every current block was delivered.
          nativeMetadata:
            baseline === "adopted"
              ? {}
              : {
                  acpInstructions: {
                    sessionId,
                    blocks: t3AcpInstructionDigests(instructionState),
                    deliveredAt: "2026-11-28T00:00:00.000Z",
                  },
                },
        };
        yield* session.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            ordinal: 2,
            now: yield* DateTime.now,
            messageText: "Continue.",
          }),
          nativeThreadHasTurns: true,
        });
        const events = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const final = events
          .flatMap((e) =>
            e.type === "turn_item.updated" && e.turnItem.type === "assistant_message"
              ? [e.turnItem]
              : [],
          )
          .findLast((item) => item.status === "completed");
        assert.strictEqual(
          final?.text,
          "Done.",
          "an adopted session must still detect verbatim instruction recitation",
        );
        assert.isDefined(final?.cutText);
        assert.deepEqual(sentPrompts, ["Continue."]);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "the correction skips slash commands and survives a refused prompt, then is sent once",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("framing-refusal-test");
        const threadId = ThreadId.make("thread-framing-refusal");
        const modelSelection = { instanceId, model: "gemini-test-low" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const sessionId = "refusal-session-1";
        const modelConfigOptions = [
          {
            id: "model",
            name: "Model",
            type: "select" as const,
            currentValue: "gemini-test-low",
            options: [{ value: "gemini-test-low", name: "Gemini Test Low" }],
          },
        ];
        let onUpdate: ((n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;
        const sentPrompts: Array<string> = [];
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: () =>
            Effect.succeed({
              processContainment: "none",
              initialize: () => Effect.void,
              authenticate: () => Effect.void,
              start: () =>
                Effect.succeed({
                  sessionId,
                  initializeResult: {
                    protocolVersion: 1,
                    agentInfo: { name: "agy", version: "1.5.20" },
                    agentCapabilities: { loadSession: true },
                  },
                  sessionSetupResult: {
                    configOptions: modelConfigOptions,
                    models: {
                      currentModelId: "gemini-test-low",
                      availableModels: [{ modelId: "gemini-test-low", name: "Gemini Test Low" }],
                    },
                  },
                }),
              loadSession: () => Effect.die("unused"),
              resumeSession: () => Effect.die("unused"),
              setMode: () => Effect.void,
              setModel: () => Effect.void,
              setConfigOption: () => Effect.succeed({ configOptions: modelConfigOptions }),
              prompt: (payload: { readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock> }) =>
                Effect.gen(function* () {
                  const text = payload.prompt
                    .flatMap((b) => (b.type === "text" ? [b.text] : []))
                    .join("\n");
                  sentPrompts.push(text);
                  if (sentPrompts.length === 1) {
                    yield* (
                      onUpdate?.({
                        sessionId,
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          messageId: "m1",
                          content: {
                            type: "text",
                            text: "Visible.\n\n<USER_REQUEST>\nFake\n</USER_REQUEST>",
                          },
                        },
                      }) ?? Effect.void
                    );
                    return { stopReason: "end_turn" as const };
                  }
                  if (sentPrompts.length === 3) {
                    return { stopReason: "refusal" as const };
                  }
                  yield* (
                    onUpdate?.({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        messageId: "m3",
                        content: { type: "text", text: "Recovered." },
                      },
                    }) ?? Effect.void
                  );
                  return { stopReason: "end_turn" as const };
                }),
              cancel: Effect.void,
              getEvents: () => Stream.empty,
              drainEvents: Effect.void,
              getModeState: Effect.succeed(null),
              getConfigOptions: Effect.succeed(modelConfigOptions),
              handleRequestPermission: () => Effect.void,
              handleElicitation: () => Effect.void,
              handleMcpConnect: () => Effect.void,
              handleMcpMessage: () => Effect.void,
              handleMcpDisconnect: () => Effect.void,
              handleMcpNotification: () => Effect.void,
              handleReadTextFile: () => Effect.void,
              handleWriteTextFile: () => Effect.void,
              handleCreateTerminal: () => Effect.void,
              handleTerminalOutput: () => Effect.void,
              handleTerminalWaitForExit: () => Effect.void,
              handleTerminalKill: () => Effect.void,
              handleTerminalRelease: () => Effect.void,
              handleSessionUpdate: (
                handler: (n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
              ) =>
                Effect.sync(() => {
                  onUpdate = handler;
                }),
              handleElicitationComplete: () => Effect.void,
              handleUnknownExtRequest: () => Effect.void,
              handleUnknownExtNotification: () => Effect.void,
              handleExtRequest: () => Effect.void,
              handleExtNotification: () => Effect.void,
              close: Effect.void,
            } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]),
        });
        const session = yield* adapter.openSession({
          threadId,
          modelSelection,
          runtimePolicy,
          providerSessionId: ProviderSessionId.make("session-refusal-1"),
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const runTurn = (ordinal: number, messageText: string) =>
          Effect.gen(function* () {
            yield* session.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                modelSelection,
                runtimePolicy,
                ordinal,
                now: yield* DateTime.now,
                messageText,
              }),
            );
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
          });
        yield* runTurn(1, "Turn 1");
        // Before agy lists its commands, a slash command must still reach it unchanged.
        yield* runTurn(2, "/help");
        yield* runTurn(3, "Turn 3");
        yield* runTurn(4, "Turn 4");
        yield* runTurn(5, "Turn 5");
        assert.lengthOf(sentPrompts, 5);
        assert.isFalse(sentPrompts[0]!.includes(ANTIGRAVITY_FRAMING_NOTE));
        assert.strictEqual(sentPrompts[1], "/help");
        assert.isTrue(sentPrompts[2]!.startsWith(`${ANTIGRAVITY_FRAMING_NOTE}\n\n`));
        // ACP drops a refused prompt, so the correction is sent again.
        assert.isTrue(sentPrompts[3]!.startsWith(`${ANTIGRAVITY_FRAMING_NOTE}\n\n`));
        assert.isFalse(sentPrompts[4]!.includes(ANTIGRAVITY_FRAMING_NOTE));
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("Antigravity assistant turn framing reply boundaries", () => {
  const opening = "<USER_REQUEST>\nFabricated request\n</USER_REQUEST>\n";
  const visible = "The actual check is still running.";

  it.effect(
    "hidden thinking after a cut still lets the usage update end it, so a later wake reply shows",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: false }, undefined, {
          agentVersion: "1.5.20",
          holdsFirstPrompt: true,
          cancelUpdates: [],
        });
        yield* opened.startTurn(1, false);
        yield* opened.awaitFirstPrompt;
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the fixture." },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          messageId: "first-reply",
          content: { type: "text", text: `${visible}\n\n${opening}` },
        });
        // Fabricated thought after the cut is suppressed, then usage_update ends that reply.
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking about the fabricated request." },
        });
        yield* opened.send(opened.usage);

        // Background command completes and the model emits a new legitimate wake reply.
        const wakeReply = "Background command finished: all checks passed.";
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          messageId: "wake-reply",
          content: { type: "text", text: wakeReply },
        });
        yield* opened.send(opened.usage);
        // Send a deterministic marker after the wake reply so we observe every event emitted up to it.
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "after-wake-marker",
          kind: "read",
          title: "Marker",
          status: "completed",
          rawInput: { path: "README.md" },
        });
        const events = yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "after-wake-marker",
        );
        const wakeItem = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === wakeReply,
        );
        assert.isDefined(
          wakeItem,
          "the legitimate wake reply after usage_update must be emitted, not swallowed into the old cut",
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "a steer during a hold releases it, so the steered reply cannot pair with an earlier line",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: false }, undefined, {
          agentVersion: "1.5.20",
          holdsFirstPrompt: true,
          cancelUpdates: [],
        });
        yield* opened.startTurn(1, false);
        yield* opened.awaitFirstPrompt;
        const started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const providerTurnId = started.findLast((event) => event.type === "provider_turn.updated")!
          .providerTurn.id;
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the fixture." },
        });
        // Pre-steer reply holds on one wrapper line (unnamed chunk, like agy 1.5).
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Before steer:\n<USER_REQUEST>\nStill typing..." },
        });
        // User steers mid-hold.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-steer-mid-hold"),
            text: "Wait, what is the closing tag?",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Steered reply mentions only the closing tag once — must not pair with the pre-steer tag.
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\nThe closing tag is:\n</USER_REQUEST>\nThat is all." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;

        const events = yield* opened.throughTerminal;
        const notices = events.filter(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        );
        assert.isEmpty(
          notices,
          "a single wrapper line in the steered reply must not pair with a pre-steer held line and trigger a cut",
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "a message held from its first character keeps its place before a later tool call",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: false }, undefined, {
          agentVersion: "1.5.20",
          holdsFirstPrompt: true,
          cancelUpdates: [],
        });
        yield* opened.startTurn(1, false);
        yield* opened.awaitFirstPrompt;
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Starting." },
        });
        const heldText = "<USER_REQUEST>\nCalling a read tool next.";
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          messageId: "held-at-zero",
          content: { type: "text", text: heldText },
        });
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "tool-after-held",
          kind: "read",
          title: "Read file",
          status: "completed",
          rawInput: { path: "README.md" },
        });
        yield* TestClock.adjust("15 seconds");
        const events = yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === heldText,
        );
        const items = events.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        const msg = items.findLast(
          (item) => item.type === "assistant_message" && item.text === heldText,
        );
        const tool = items.findLast((item) => item.nativeItemRef?.nativeId === "tool-after-held");
        assert.isDefined(msg);
        assert.isDefined(tool);
        assert.isBelow(
          msg!.ordinal,
          tool!.ordinal,
          "an assistant message emitted before a tool call must keep an earlier ordinal even when held at character 0",
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("a framing Stop that lands after the turn ended cancels nothing", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("framing-stop-race-test");
      const threadId = ThreadId.make("thread-framing-stop-race");
      const modelSelection = { instanceId, model: "gemini-test-low" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      let onUpdate: ((n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;
      let cancels = 0;
      const sessionId = "stop-race-session-1";
      const modelConfigOptions = [
        {
          id: "model",
          name: "Model",
          type: "select" as const,
          currentValue: "gemini-test-low",
          options: [{ value: "gemini-test-low", name: "Gemini Test Low" }],
        },
      ];
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        continuationRequests: { offer: () => Effect.void },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        makeRuntime: () =>
          Effect.succeed({
            processContainment: "none",
            initialize: () => Effect.void,
            authenticate: () => Effect.void,
            start: () =>
              Effect.succeed({
                sessionId,
                initializeResult: {
                  protocolVersion: 1,
                  agentInfo: { name: "agy", version: "1.5.20" },
                  agentCapabilities: { loadSession: true },
                },
                sessionSetupResult: {
                  configOptions: modelConfigOptions,
                  models: {
                    currentModelId: "gemini-test-low",
                    availableModels: [{ modelId: "gemini-test-low", name: "Gemini Test Low" }],
                  },
                },
              }),
            loadSession: () => Effect.die("unused"),
            resumeSession: () => Effect.die("unused"),
            setMode: () => Effect.void,
            setModel: () => Effect.void,
            setConfigOption: () => Effect.succeed({ configOptions: modelConfigOptions }),
            prompt: () =>
              Effect.gen(function* () {
                // Start a background command (IsDaemon: true -> isBackgroundCommand = true).
                yield* (
                  onUpdate?.({
                    sessionId,
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "bg-daemon-1",
                      kind: "execute",
                      title: "Run dev server",
                      status: "in_progress",
                      rawInput: { CommandLine: "node server.js", IsDaemon: true },
                    },
                  }) ?? Effect.void
                );
                // Emit >4000 suppressed chars in one update, then immediately return end_turn.
                yield* (
                  onUpdate?.({
                    sessionId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      messageId: "m1",
                      content: {
                        type: "text",
                        text: `Running.\n\n<USER_REQUEST>\n${"x".repeat(4100)}\n</USER_REQUEST>\n`,
                      },
                    },
                  }) ?? Effect.void
                );
                return { stopReason: "end_turn" as const };
              }),
            cancel: Effect.sync(() => {
              cancels += 1;
            }),
            getEvents: () => Stream.empty,
            drainEvents: Effect.void,
            getModeState: Effect.succeed(null),
            getConfigOptions: Effect.succeed(modelConfigOptions),
            handleRequestPermission: () => Effect.void,
            handleElicitation: () => Effect.void,
            handleMcpConnect: () => Effect.void,
            handleMcpMessage: () => Effect.void,
            handleMcpDisconnect: () => Effect.void,
            handleMcpNotification: () => Effect.void,
            handleReadTextFile: () => Effect.void,
            handleWriteTextFile: () => Effect.void,
            handleCreateTerminal: () => Effect.void,
            handleTerminalOutput: () => Effect.void,
            handleTerminalWaitForExit: () => Effect.void,
            handleTerminalKill: () => Effect.void,
            handleTerminalRelease: () => Effect.void,
            handleSessionUpdate: (
              handler: (n: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
            ) =>
              Effect.sync(() => {
                onUpdate = handler;
              }),
            handleElicitationComplete: () => Effect.void,
            handleUnknownExtRequest: () => Effect.void,
            handleUnknownExtNotification: () => Effect.void,
            handleExtRequest: () => Effect.void,
            handleExtNotification: () => Effect.void,
            close: Effect.void,
          } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]),
      });
      const session = yield* adapter.openSession({
        threadId,
        modelSelection,
        runtimePolicy,
        providerSessionId: ProviderSessionId.make("session-stop-race-1"),
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          ordinal: 1,
          now: yield* DateTime.now,
          messageText: "Start the daemon",
        }),
      );
      const events = yield* session.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      // Yield so the forked framing interruptTurn fiber gets a chance to run after completion.
      yield* Effect.yieldNow;
      yield* TestClock.adjust("100 millis");
      const terminal = events.at(-1);
      assert.strictEqual(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.strictEqual(
        cancels,
        0,
        "framing Stop must not send session/cancel after the turn already completed with surviving background work",
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 work after the prompt ends", () => {
  const openSilentPrompt = Effect.fn("openSilentPrompt")(function* (options: {
    readonly legacy?: boolean;
    readonly appTool?: boolean;
    readonly stale?: boolean;
    readonly status?: number;
    readonly format?: number;
    readonly payload?: Uint8Array;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "antigravity-silent-" });
    const profile = path.join(directory, "antigravity-acp");
    yield* fs.makeDirectory(profile);
    const conversations = path.join(directory, "conversations");
    yield* fs.makeDirectory(conversations);
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db"))),
      (db) => Effect.sync(() => db.close()),
    );
    database.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB" +
        (options.legacy ? ")" : ", step_format INTEGER)"),
    );
    // Field 20 contains PLANNER_RESPONSE. An empty planner has no tool calls.
    const final = Buffer.from([0xa2, 0x01, 0]);
    const add = database.prepare(
      "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
    );
    add.run(1, 14, 3, Buffer.alloc(0));
    add.run(2, 15, 3, final);
    const opened = yield* openSessionWithRunningCommand(
      options.appTool ? { ServerName: "t3-code", ToolName: "ask_user" } : {},
      { kind: "other", title: options.appTool ? "Run mcp_t3-code_ask_user" : "Check notes" },
      { agentVersion: "1.5.25", holdsFirstPrompt: true },
      undefined,
      { directory, profile, onPromptEnd: Effect.void },
    );
    yield* opened.startTurn(1, false);
    yield* opened.awaitFirstPrompt;
    if (!options.stale) add.run(3, 14, 3, Buffer.alloc(0));
    add.run(4, 15, options.status ?? 3, options.payload ?? final);
    if (!options.legacy)
      database.prepare("UPDATE steps SET step_format = ? WHERE idx = 4").run(options.format ?? 0);
    yield* opened.send({
      sessionUpdate: "tool_call_update",
      toolCallId: opened.command.toolCallId,
      status: "completed",
    });
    return {
      ...opened,
      directory,
      addStep: (index: number, type: number, payload: Uint8Array) => {
        add.run(index, type, 3, payload);
        if (!options.legacy)
          database.prepare("UPDATE steps SET step_format = 0 WHERE idx = ?").run(index);
      },
      untilRetry: (attempt: number) =>
        opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running" &&
            event.turnItem.retry?.attempt === attempt,
        ),
    };
  });

  // Planner field 1 is the answer. A missing field need not mean a blank answer.
  const blankReply = Buffer.from([0xa2, 1, 4, 0x0a, 2, 0x20, 0x0a]);
  it.effect.each(["inactivity", "usage", "app tool"] as const)(
    "settles a stalled prompt with only whitespace in the native answer (%s)",
    (mode) =>
      Effect.gen(function* () {
        const opened = yield* openSilentPrompt({
          payload: blankReply,
          appTool: mode === "app tool",
        });
        if (mode !== "inactivity") {
          yield* opened.send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " \n" },
          });
          yield* opened.send(opened.usage);
        }
        yield* TestClock.adjust(mode === "inactivity" ? "15 minutes" : "10 seconds");
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          mode === "app tool" ? "completed" : "failed",
        );
        if (mode !== "app tool")
          assert.equal(
            terminal?.type === "turn.terminal" && terminal.failure?.code,
            "EMPTY_RESPONSE",
          );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { before: "an answer", toolCall: false, status: "completed" },
    { before: "only words beside a tool call", toolCall: true, status: "failed" },
  ] as const)(
    "a blank step after a wake ends a stalled prompt as $status when it wrote $before",
    ({ toolCall, status }) =>
      Effect.gen(function* () {
        const text = "All tests pass.";
        const planner = Buffer.concat([
          Buffer.from([0x0a, text.length]),
          Buffer.from(text),
          ...(toolCall ? [Buffer.from([0x3a, 0])] : []),
        ]);
        const opened = yield* openSilentPrompt({
          payload: Buffer.concat([Buffer.from([0xa2, 1, planner.length]), planner]),
        });
        const say = (chunk: string) =>
          opened
            .send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: chunk },
            })
            .pipe(Effect.andThen(opened.send(opened.usage)));
        yield* say(text);
        opened.addStep(5, 14, Buffer.alloc(0));
        opened.addStep(6, 15, blankReply);
        yield* say(" \n");
        yield* TestClock.adjust("10 seconds");
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, status);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { name: "a finished reply", completed: true, options: {} },
    { name: "an older log without a format", completed: true, options: { legacy: true } },
    { name: "an earlier turn", completed: false, options: { stale: true } },
    { name: "a pending reply", completed: false, options: { status: 2 } },
    { name: "an unknown format", completed: false, options: { format: 1 } },
    {
      name: "a truncated planner",
      completed: false,
      options: { payload: Buffer.from([0xa2, 1, 4, 8]) },
    },
    {
      name: "a planner with a tool call",
      completed: false,
      options: { payload: Buffer.from([0xa2, 1, 2, 0x3a, 0]) },
    },
    {
      name: "an oversized step",
      completed: false,
      options: { payload: Buffer.alloc(1024 * 1024 + 1) },
    },
  ])("checks a silent prompt against the native log with $name", ({ options, completed }) =>
    Effect.gen(function* () {
      const opened = yield* openSilentPrompt(options);
      yield* TestClock.adjust("15 minutes");
      const terminal = (yield* opened.throughTerminal).at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        completed ? "completed" : "failed",
      );
      if (completed) assert.equal(terminal?.type === "turn.terminal" && terminal.failure, null);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "checks a closed reply early and recycles its silent runtime after a pending wake",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSilentPrompt({});
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const inbox = path.join(
          opened.directory,
          "brain",
          "mock-session-1",
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(inbox, { recursive: true });
        yield* fs.writeFileString(
          path.join(inbox, "wake.json"),
          JSON.stringify({
            sender: "task",
            id: "wake",
            priority: "MESSAGE_PRIORITY_HIGH",
          }),
        );
        const reply = (text: string) =>
          opened
            .send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            })
            .pipe(Effect.andThen(opened.send(opened.usage)));
        yield* reply("The operation finished.");
        yield* TestClock.adjust("10 seconds");
        assert.equal(yield* Queue.take(opened.inactivityChecks), "rearm");
        assert.isTrue(opened.session.canReuseLoadedThread?.(opened.providerThread));
        yield* fs.writeFileString(path.join(inbox, "read.json"), JSON.stringify({ wake: true }));
        yield* reply("I also saw the wake.");
        yield* TestClock.adjust("10 seconds");
        assert.equal(yield* Queue.take(opened.inactivityChecks), "retired");
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.isFalse(opened.session.canReuseLoadedThread?.(opened.providerThread));
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the prompt open when activity follows the reply in the same millisecond", () =>
    Effect.gen(function* () {
      const opened = yield* openSilentPrompt({});
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Done." },
      });
      yield* opened.send(opened.usage);
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "One more thing." },
      });
      yield* TestClock.adjust("11 seconds");
      assert.isTrue(opened.session.canReuseLoadedThread?.(opened.providerThread));
      yield* opened.finishFirstPrompt;
      const terminal = (yield* opened.throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.isTrue(opened.session.canReuseLoadedThread?.(opened.providerThread));
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["restart", "working child", "ordinary send", "new session"] as const)(
    "clears an auto-resume only before its first restart prompt (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "antigravity-resume-" });
        const records = (id: string, kind: string) =>
          path.join(directory, "brain", id, ".system_generated", kind);
        const child = records("mock-session-1", "subagents");
        if (scenario === "working child") {
          const messages = records("child-1", "messages");
          for (const folder of [messages, child, records("mock-session-1", "messages")]) {
            yield* fs.makeDirectory(folder, { recursive: true });
          }
          yield* fs.writeFileString(
            path.join(child, "child-1.json"),
            JSON.stringify({
              conversationId: "child-1",
            }),
          );
          yield* fs.writeFileString(
            path.join(messages, "launch.json"),
            JSON.stringify({
              sender: "mock-session-1",
              sourceMetadata: { tool: { toolCall: { id: "child", name: "invoke_subagent" } } },
            }),
          );
        }
        const opened = yield* openSessionWithRunningCommand(
          {},
          { kind: "other", title: "Check notes" },
          undefined,
          undefined,
          {
            directory,
            resume: scenario !== "new session",
            onPromptEnd:
              scenario === "working child"
                ? fs.remove(child, { recursive: true }).pipe(Effect.orDie)
                : Effect.void,
          },
        );
        const restart = scenario !== "ordinary send";
        yield* opened.startTurn(
          1,
          false,
          restart ? "Continue where you left off." : undefined,
          restart,
        );
        yield* opened.throughTerminal;
        assert.equal(opened.cancels(), scenario === "restart" ? 1 : 0);
        yield* opened.releaseSteer;
        yield* opened.startTurn(2, false, "Continue where you left off.", true);
        yield* opened.throughTerminal;
        assert.equal(opened.cancels(), scenario === "restart" ? 1 : 0);
      }).pipe(Effect.provide(layerSession)),
  );

  // agy 1.6.3 records each failed model request as an error step and sends its client nothing.
  it.effect("shows the model requests agy retries, and that one got through", () =>
    Effect.gen(function* () {
      const nested = (field: number, bytes: Uint8Array) => {
        const varint = (value: number): number[] =>
          value < 0x80 ? [value] : [(value & 0x7f) | 0x80, ...varint(value >> 7)];
        return Buffer.concat([
          Buffer.from([...varint(field * 8 + 2), ...varint(bytes.length)]),
          bytes,
        ]);
      };
      const failed = (attempt: number) =>
        nested(
          24,
          nested(
            3,
            nested(
              2,
              Buffer.from(
                `API error (attempt ${attempt}): Error 503, Message: The model is overloaded. Please try again later., Status: UNAVAILABLE, Details: []`,
              ),
            ),
          ),
        );
      const opened = yield* openSilentPrompt({ status: 2 });
      opened.addStep(5, 17, failed(1));
      yield* TestClock.adjust("4 seconds");
      yield* opened.untilRetry(1);
      opened.addStep(6, 17, failed(2));
      yield* TestClock.adjust("4 seconds");
      yield* opened.untilRetry(2);
      // Nothing new was recorded, so nothing is repeated.
      yield* TestClock.adjust("8 seconds");
      opened.addStep(7, 15, Buffer.from([0xa2, 0x01, 0]));
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      const rows = (yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "completed",
      )).flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "error"
          ? [event.turnItem]
          : [],
      );
      assert.lengthOf(rows, 1);
      assert.equal(rows[0]?.retry?.attempt, 2);
      assert.deepInclude(rows[0]?.failure, {
        code: "UNAVAILABLE",
        message: "The model is overloaded. Please try again later.",
      });
      yield* opened.finishFirstPrompt;
      const terminal = (yield* opened.throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  const errorScenarios = [
    "verification",
    "quota",
    "stale",
    "network",
    "pre-model",
    "timeout",
    "not-found",
    "pre-model-not-found",
    "steered-not-found",
    "steered-stale",
    "status-not-found",
    "gateway",
    "missing-signature",
    "invalid-signature",
    "other-signature",
    "silent-gateway",
    "http",
    "media-limit",
  ] as const;
  it.effect.each(errorScenarios)(
    "reads the native conversation's current error step (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "antigravity-outcome-" });
        const conversations = path.join(directory, "conversations");
        yield* fs.makeDirectory(conversations);
        const database = yield* Effect.acquireRelease(
          Effect.sync(
            () => new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db")),
          ),
          (db) => Effect.sync(() => db.close()),
        );
        const verificationUrl = "https://accounts.google.com/v3/signin/continue?plt=fixture";
        const verification = JSON.stringify({
          error: {
            code: 403,
            status: "PERMISSION_DENIED",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                domain: "cloudcode-pa.googleapis.com",
                reason: "VALIDATION_REQUIRED",
                metadata: { validation_url: verificationUrl },
              },
            ],
          },
        });
        const quota = "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 4m42s.";
        database.exec(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
        );
        const add = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
        add.run(0, 17, Buffer.from(verification));
        const gateway =
          "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []";
        const steered = scenario.startsWith("steered-");
        const onPromptEnd = Effect.sync(() => {
          if (scenario === "stale") return;
          // A background reply between prompt dispatch and input recording belongs to earlier work.
          if (scenario.startsWith("pre-model")) add.run(1, 15, Buffer.alloc(0));
          add.run(2, 14, Buffer.alloc(0));
          if (!scenario.startsWith("pre-model")) add.run(3, 15, Buffer.alloc(0));
          if (scenario === "steered-not-found") return;
          const payload = {
            verification,
            quota,
            network: 'request failed: Post "https://example.test/generate?alt=sse": EOF2&fixture',
            "pre-model": "stream reading error: unexpected EOF2&fixture",
            timeout: "request failed: stream idle timeout (5m0s): context deadline exceeded",
            "not-found":
              "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
            "pre-model-not-found":
              "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
            "steered-stale":
              "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
            "status-not-found":
              "NOT_FOUND (code 404): Requested entity was not found.\u001aHTTP 404 Not Found",
            gateway,
            "missing-signature": "messages.2.content.1.thinking.signature: Field required",
            "invalid-signature": "messages.391.content.4: Invalid `signature` in `thinking` block",
            "other-signature": "messages.2.content.1.tool.signature: Field required",
            "silent-gateway": gateway,
            http: "HTTP 403 Forbidden: stream reading error: unexpected EOF",
            "media-limit":
              "agent executor error: generating and executing: resolving message[205] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824",
          }[scenario];
          add.run(4, 17, Buffer.from(`\u0012n${payload}\nError ID: fixture`));
        });

        const silent = scenario === "silent-gateway";
        const opened = yield* openSessionWithRunningCommand(
          {},
          { kind: "other", title: "Check notes" },
          silent || steered ? { agentVersion: "1.5.25", holdsFirstPrompt: true } : undefined,
          undefined,
          { directory, onPromptEnd },
        );
        const now = yield* DateTime.now;
        yield* opened.startTurn(1, false);
        if (steered) {
          yield* opened.awaitFirstPrompt;
          yield* monitorSteer(opened, yield* runningTurnId(opened));
          add.run(5, 14, Buffer.alloc(0));
          if (scenario === "steered-not-found") {
            add.run(6, 17, Buffer.from("NOT_FOUND (code 404): Requested entity was not found."));
          }
          yield* opened.releaseSteer;
        }
        if (silent) {
          yield* opened.awaitFirstPrompt;
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: opened.command.toolCallId,
            status: "completed",
          });
          yield* TestClock.adjust("15 minutes");
        }
        const settled = yield* opened.throughTerminal;
        const terminal = settled.at(-1);
        assert.equal(terminal?.type, "turn.terminal");
        if (terminal?.type !== "turn.terminal") return;
        if (
          scenario === "missing-signature" ||
          scenario === "invalid-signature" ||
          scenario === "media-limit"
        ) {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.threadDisposition, "broken");
          assert.deepInclude(terminal.failure, {
            code:
              scenario === "media-limit"
                ? ANTIGRAVITY_MEDIA_LIMIT_CODE
                : "INVALID_THINKING_SIGNATURE",
          });
          const update = settled.findLast((event) => event.type === "provider_thread.updated");
          assert.ok(update?.type === "provider_thread.updated");
          assert.equal(
            update.providerThread.nativeMetadata?.invalidatedAcpSessionId,
            opened.providerThread.nativeThreadRef?.nativeId,
          );
          // Dispatch changes the row's status before the session is opened.
          const providerThread = { ...update.providerThread, status: "active" as const };
          assert.isFalse(opened.session.canReuseLoadedThread?.(providerThread));
          assert.instanceOf(
            yield* Effect.flip(opened.session.resumeThread({ providerThread })),
            ProviderAdapter.ProviderAdapterResumeThreadError,
          );
        } else {
          assert.equal(terminal.threadDisposition, "reusable");
        }
        if (scenario === "network" || scenario === "timeout" || scenario === "pre-model") {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.threadDisposition, "reusable");
          assert.deepInclude(terminal.failure, {
            class: "transport_error",
            retryable: scenario !== "pre-model",
            code: scenario === "timeout" ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
          });
          assert.notInclude(terminal.failure?.message ?? "", "example.test");
        }
        if (scenario.endsWith("not-found")) {
          assert.equal(terminal.status, "failed");
          assert.deepInclude(terminal.failure, {
            message: "Requested entity was not found.",
            class: "provider_error",
            code: "NOT_FOUND",
            retryable: scenario !== "pre-model-not-found",
          });
        }
        if (scenario === "gateway" || silent) {
          assert.equal(terminal.status, "failed");
          assert.deepInclude(terminal.failure, {
            message: "Bad Gateway: Failed to connect to backend API",
            code: "502 Bad Gateway",
            retryable: true,
          });
        }
        if (scenario === "http") assert.notEqual(terminal.failure?.class, "transport_error");
        if (scenario === "stale" || scenario === "steered-stale")
          assert.equal(terminal.status, "completed");
        if (scenario === "verification") {
          assert.deepInclude(terminal.failure, { class: "permission_error", verificationUrl });
        }
        if (scenario === "quota") {
          assert.deepInclude(terminal.failure, {
            class: "usage_limit",
            resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 4, seconds: 42 })),
          });
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["park", "Stop"] as const)(
    "follows a worker again after a later board post, ending on %s",
    (ending) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-swarm-" });
        const root = "mock-session-1";
        const worker = "worker-1";
        const write = (id: string, kind: string, name: string, lines: ReadonlyArray<unknown>) => {
          const folder = path.join(directory, "brain", id, ".system_generated", kind);
          return fs
            .makeDirectory(folder, { recursive: true })
            .pipe(
              Effect.andThen(
                fs.writeFileString(
                  path.join(folder, name),
                  lines.map((line) => JSON.stringify(line)).join("\n"),
                ),
              ),
            );
        };
        const roster = (wake_mode: string) =>
          write(root, "swarm", "members.json", [
            {
              members: { research: { conversation_id: worker, phase: "RUNNING", wake_mode } },
            },
          ]);
        const transcript = (...responses: ReadonlyArray<string>) =>
          write(
            worker,
            "logs",
            "transcript.jsonl",
            responses.map((content, step_index) => ({
              content,
              step_index,
              type: "PLANNER_RESPONSE",
              status: "DONE",
            })),
          );
        yield* write(worker, "messages", "launch.json", [
          {
            sender: root,
            sourceMetadata: { tool: { toolCall: { id: "call_research", name: "swarm" } } },
          },
        ]);
        yield* roster("mentions");
        yield* transcript("First reply");
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.25", holdsFirstPrompt: false },
          { directory, typeName: "swarm-worker" },
        );
        yield* opened.startTurn(1, false);
        const first = yield* opened.throughTerminal;
        const original = first.findLast((event) => event.type === "subagent.updated");
        assert(original?.type === "subagent.updated");
        assert.equal(original.subagent.status, "idle");
        const replies = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
          events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.threadId === original.subagent.childThreadId
              ? [event.turnItem.text]
              : [],
          );
        assert.deepEqual(replies(first), ["First reply"]);
        yield* opened.startTurn(2, false);
        const providerTurnId = yield* runningTurnId(opened);
        const post = (id: string) =>
          opened.send({
            sessionUpdate: "tool_call",
            toolCallId: id,
            kind: "other",
            title: "Run post_message",
            status: "completed",
            rawInput: { content: "Check this" },
          });
        const throughPost = (id: string) =>
          opened.until(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === id,
          );
        yield* roster("working");
        yield* post("call_wake");
        const awake = yield* throughPost("call_wake");
        const revived = awake.findLast((event) => event.type === "subagent.updated");
        assert(revived?.type === "subagent.updated");
        assert.deepInclude(revived.subagent, {
          id: original.subagent.id,
          status: "running",
          runId: RunId.make("run-antigravity-wake-2"),
          childThreadId: original.subagent.childThreadId,
        });
        assert.deepEqual(replies(awake), []);
        assert.isFalse(awake.some((event) => event.type === "app_thread.created"));
        yield* transcript("First reply", "Second reply");
        yield* TestClock.adjust("2 seconds");
        const second = yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Second reply",
        );
        assert.deepEqual(replies(second), ["Second reply"]);
        if (ending === "park") {
          yield* roster("mentions");
          yield* post("call_park");
          const parked = yield* throughPost("call_park");
          const idle = parked.findLast((event) => event.type === "subagent.updated");
          assert(idle?.type === "subagent.updated");
          assert.equal(idle.subagent.status, "idle");
          yield* opened.releaseSteer;
        } else {
          const stop = yield* opened.session
            .interruptTurn({
              providerThread: opened.providerThread,
              providerTurnId,
              requestRuntimeRestart: true,
            })
            .pipe(Effect.forkScoped);
          yield* opened.awaitCancel;
          yield* opened.releaseSteer;
          yield* Fiber.join(stop);
        }
        const finished = yield* opened.throughTerminal;
        const terminal = finished.at(-1);
        assert(terminal?.type === "turn.terminal");
        assert.equal(terminal.status, ending === "park" ? "completed" : "interrupted");
        yield* transcript("First reply", "Second reply", "Too late");
        yield* TestClock.adjust("4 seconds");
        assert.deepEqual(replies(yield* opened.drainEvents), []);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "protects a hidden swarm worker's progress and background command until it finishes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quiet-swarm-" });
        const write = (id: string, kind: string, file: string, values: ReadonlyArray<unknown>) => {
          const folder = path.join(directory, "brain", id, ".system_generated", kind);
          return fs
            .makeDirectory(folder, { recursive: true })
            .pipe(
              Effect.andThen(
                fs.writeFileString(
                  path.join(folder, file),
                  values.map((row) => JSON.stringify(row)).join("\n"),
                ),
              ),
            );
        };
        const roster = (wake_mode: string) =>
          write("mock-session-1", "swarm", "members.json", [
            {
              members: {
                worker: { conversation_id: "worker", role: "worker", phase: "RUNNING", wake_mode },
              },
            },
          ]);
        const transcript = (...rows: ReadonlyArray<unknown>) =>
          write("worker", "logs", "transcript.jsonl", rows);
        const first = { step_index: 0, type: "PLANNER_RESPONSE", content: "Started" };
        const next = { step_index: 1, type: "PLANNER_RESPONSE", content: "Updated" };
        yield* roster("working");
        yield* transcript(first);
        const opened = yield* openSessionWithRunningCommand(
          {},
          { kind: "other", title: "Check notes" },
          { agentVersion: "1.5.25", holdsFirstPrompt: true },
          undefined,
          { directory, onPromptEnd: Effect.void },
        );
        yield* opened.startTurn(1, false);
        yield* opened.awaitFirstPrompt;
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
        });
        const check = (expected: string) =>
          TestClock.adjust("15 minutes").pipe(
            Effect.andThen(Queue.take(opened.inactivityChecks)),
            Effect.tap((result) => Effect.sync(() => assert.equal(result, expected))),
          );
        yield* transcript(first, next);
        yield* check("rearm");
        const task = {
          step_index: 2,
          type: "RUN_COMMAND",
          status: "RUNNING",
          created_at: "2026-12-09T02:43:45Z",
          content: "Tool is running as a background task with task id: worker/task-1",
        };
        const wait = {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "swarm_wait" }],
        };
        yield* transcript(first, next, task, wait);
        yield* roster("mentions");
        yield* check("rearm");
        yield* check("rearm");
        yield* transcript(first, next, task, wait, {
          step_index: 4,
          type: "SYSTEM_MESSAGE",
          content:
            '[Message] sender=worker/task-1 priority=MESSAGE_PRIORITY_LOW content=Task id "worker/task-1" finished with result: done',
        });
        yield* check("retired");
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert(terminal?.type === "turn.terminal");
        assert.equal(terminal.status, "failed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("adopts an unreported child after the process lost its launch", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-continued-agy-" });
      const parent = "mock-session-1";
      const write = (id: string, kind: string, name: string, value: unknown) => {
        const folder = path.join(directory, "brain", id, ".system_generated", kind);
        return fileSystem
          .makeDirectory(folder, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(folder, name + ".json"), JSON.stringify(value)),
            ),
          );
      };
      yield* write(parent, "subagents", "original", {
        state: "SUBAGENT_STATE_ALIVE",
        conversationId: "original",
      });
      yield* write("original", "messages", "launch", {
        sender: parent,
        sourceMetadata: {
          tool: {
            conversationId: parent,
            toolCall: {
              id: "call_before_restart",
              name: "invoke_subagent",
              argumentsJson: JSON.stringify({ Role: "Reviewer", Prompt: "Check the guide" }),
            },
          },
        },
      });
      const opened = yield* openSessionWithRunningCommand(
        {},
        { kind: "other", title: "Check notes" },
        { agentVersion: "1.5.11", holdsFirstPrompt: true },
        undefined,
        { directory, onPromptEnd: Effect.void },
      );
      yield* opened.startTurn(1, false);
      yield* opened.awaitFirstPrompt;
      const events = yield* opened.until(
        (event) =>
          event.type === "provider_turn.updated" &&
          event.providerTurn.tokenUsage?.usedTokens === opened.usage.used,
      );
      const children = events.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent] : [],
      );
      assert.lengthOf(children, 1);
      assert.deepInclude(children[0], {
        status: "running",
        title: "Reviewer",
        prompt: "Check the guide",
      });
      assert.equal(children[0]?.nativeTaskRef?.nativeId, "call_before_restart");
      yield* write(parent, "messages", "reported", { sender: "original" });
      yield* opened.finishFirstPrompt;
      const ended = yield* opened.throughTerminal;
      assert.deepEqual(
        ended.flatMap((event) =>
          event.type === "subagent.updated" ? [[event.subagent.id, event.subagent.status]] : [],
        ),
        [[children[0]?.id, "idle"]],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // agy answers a steered prompt only when the next one arrives, so a steered turn can stay open
  // for hours; a child that reported meanwhile must not keep showing as running.
  it.effect("idles a detached subagent that reports while a steered prompt is still open", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const opened = yield* openSessionWithRunningCommand(
        {},
        undefined,
        {
          agentVersion: "1.5.11",
          holdsFirstPrompt: true,
        },
        { directory: profile, typeName: "research" },
      );
      const { session, providerThread, usage, send, startTurn, until } = opened;
      yield* startTurn(1, false);
      yield* opened.awaitFirstPrompt;
      const prompt = yield* until((event) => event.type === "subagent.updated");
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      const launched = prompt.findLast((event) => event.type === "subagent.updated");
      assert.equal(launched?.type === "subagent.updated" && launched.subagent.status, "running");

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
        timestamp: "2026-11-21T10:55:42Z",
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The researcher found it." },
      });
      // The usage event follows any change to the child caused by that same reply.
      yield* send({ ...usage, used: 9_100 });
      const midTurn = yield* until(
        (event) =>
          event.type === "provider_turn.updated" &&
          event.providerTurn.tokenUsage?.usedTokens === 9_100,
      );
      yield* write(records("child-1", "messages"), "next.json", {
        sender: "mock-session-1",
        timestamp: "2026-11-21T10:55:43Z",
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I asked again." },
      });
      yield* send({ ...usage, used: 9_200 });
      const revived = yield* until(
        (event) =>
          event.type === "provider_turn.updated" &&
          event.providerTurn.tokenUsage?.usedTokens === 9_200,
      );
      assert.deepEqual(
        revived.flatMap((event) =>
          event.type === "subagent.updated" ? [[event.subagent.id, event.subagent.status]] : [],
        ),
        [[launched?.type === "subagent.updated" && launched.subagent.id, "running"]],
      );
      assert.isFalse(revived.some((event) => event.type === "app_thread.created"));
      yield* write(records("mock-session-1", "messages"), "again.json", { sender: "child-1" });
      yield* opened.releaseSteer;
      assert.include(
        midTurn.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        ),
        "idle",
        "a reported subagent must leave running before the steered prompt settles",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { duringPrompt: false, typeName: "research" },
    { duringPrompt: true, typeName: "research" },
    { duringPrompt: false, typeName: "image-generator" },
    { duringPrompt: false, typeName: "swarm-worker" },
  ] as const)(
    "projects a native subagent timeline and settles it when it reports (during prompt: $duringPrompt, type: $typeName)",
    ({ duringPrompt, typeName }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-antigravity-subagents-",
        });
        const write = (id: string, kind: string, name: string, value: unknown) =>
          Effect.gen(function* () {
            const directory = path.join(dataDirectory, "brain", id, ".system_generated", kind);
            yield* fs.makeDirectory(directory, { recursive: true });
            yield* fs.writeFileString(path.join(directory, name), JSON.stringify(value));
          });
        yield* write("mock-session-1", "subagents", "child-1.json", {});
        yield* write("child-1", "messages", "launch.json", {
          sender: "mock-session-1",
          sourceMetadata: {
            tool: {
              toolCall: {
                id: "call_research",
                name: typeName === "swarm-worker" ? "swarm" : "invoke_subagent",
              },
            },
          },
        });
        const image = path.join(
          yield* fs.realPath(dataDirectory),
          "brain",
          "mock-session-1",
          "result.png",
        );
        yield* fs.writeFileString(image, "image");
        const step = path.join(
          dataDirectory,
          "brain",
          "child-1",
          ".system_generated",
          "steps",
          "1",
        );
        yield* fs.makeDirectory(step, { recursive: true });
        yield* fs.writeFileString(
          path.join(step, "output.txt"),
          `Generated image is saved at ${image}`,
        );
        const logs = path.join(dataDirectory, "brain", "child-1", ".system_generated", "logs");
        yield* fs.makeDirectory(logs, { recursive: true });
        const transcriptPath = path.join(logs, "transcript.jsonl");
        const replyText = {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          model: "gemini-child-high",
          content: "I found the answer.",
        };
        const transcript = [
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            thinking: "Checking the evidence.",
            tool_calls: [{ name: "read_file", args: { Path: '"README.md"' } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "A note." },
        ];
        const writeTranscript = (finished: boolean) =>
          fs.writeFileString(
            transcriptPath,
            (finished ? [...transcript, replyText] : transcript)
              .map((line) => JSON.stringify(line))
              .join("\n"),
          );
        yield* writeTranscript(duringPrompt);
        const report = write("mock-session-1", "messages", "report.json", { sender: "child-1" });
        if (duringPrompt) yield* report;
        const { usage, offers, send, startTurn, throughPromptSettled, throughTerminal, until } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            directory: dataDirectory,
            typeName,
          });
        yield* startTurn(1, false);
        const statuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
          events.flatMap((event) =>
            event.type === "subagent.updated" ? [event.subagent.status] : [],
          );
        const prompt = yield* throughPromptSettled;
        assert.equal(statuses(prompt).at(-1), duringPrompt ? "idle" : "running");
        let live: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> = [];
        if (!duringPrompt) {
          assert.isTrue(
            prompt.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "reasoning" &&
                event.turnItem.text === "Checking the evidence.",
            ),
          );
          yield* writeTranscript(true);
          yield* TestClock.adjust("2 seconds");
          live = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === replyText.content,
          );
          yield* report;
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "The researcher found it." },
          });
          yield* send(usage);
          yield* TestClock.adjust("3 seconds");
        }
        const run = yield* throughTerminal;
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.equal(statuses([...prompt, ...run]).at(-1), "idle");
        const child = [...prompt, ...run].findLast((event) => event.type === "subagent.updated");
        if (!duringPrompt)
          assert.isTrue(
            live.some(
              (event) =>
                event.type === "subagent.updated" &&
                event.subagent.status === "running" &&
                event.subagent.model === "gemini-child-high",
            ),
          );
        assert.equal(child?.subagent.model, "gemini-child-high");
        assert.deepEqual(
          child?.subagent.imagePaths,
          typeName === "image-generator" ? [image] : undefined,
        );
        const reply = [...prompt, ...live, ...run].flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === child?.subagent.childThreadId
            ? [event.turnItem]
            : [],
        );
        assert.includeDeepMembers(
          reply.map((item) => ({ type: item.type, text: "text" in item ? item.text : undefined })),
          [
            { type: "reasoning", text: "Checking the evidence." },
            { type: "dynamic_tool", text: undefined },
            { type: "assistant_message", text: "I found the answer." },
          ],
        );
        assert.lengthOf(offers, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["before end_turn", "between replies", "stalled", "already read"] as const)(
    "keeps a native wake in the same turn until a reply or the quiet limit (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pending-reply-" });
        const records = path.join(directory, "brain", "mock-session-1", ".system_generated");
        const inbox = path.join(records, "messages");
        yield* fs.makeDirectory(inbox, { recursive: true });
        const wake = fs.writeFileString(
          path.join(inbox, "wake.json"),
          JSON.stringify({
            sender: "task-2",
            id: "task-wake",
            priority: "MESSAGE_PRIORITY_HIGH",
          }),
        );
        const read = fs.writeFileString(
          path.join(inbox, "read.json"),
          JSON.stringify({ "task-wake": true }),
        );
        const waiting = yield* Deferred.make<void>();
        const early = scenario === "before end_turn";
        let observe = early;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          early ? { kind: "other", title: "Check notes" } : undefined,
          undefined,
          undefined,
          {
            directory,
            onPromptEnd: early ? wake.pipe(Effect.orDie) : Effect.void,
            onWaitingForWake: Effect.suspend(() =>
              observe ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid) : Effect.void,
            ),
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.throughPromptSettled;
        if (!early) {
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { exit_code: 0, output: "Done" },
          });
          yield* opened.send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "First result" },
          });
          yield* opened.send(opened.usage);
          yield* wake;
          observe = true;
          if (scenario === "already read") yield* read;
        }
        yield* TestClock.adjust("9 seconds");
        if (scenario !== "already read") {
          // Wait for the asynchronous inbox read to arm the extended quiet window.
          yield* Deferred.await(waiting);
          const pending = yield* opened.drainEvents;
          assert.isFalse(pending.some((event) => event.type === "turn.terminal"));
          if (scenario === "stalled") {
            yield* TestClock.adjust("2 minutes");
          } else {
            yield* opened.send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Second result" },
            });
            yield* read;
            yield* opened.send(opened.usage);
            yield* TestClock.adjust("3 seconds");
          }
        }
        const events = yield* opened.throughTerminal;
        const terminal = events.at(-1);
        assert(terminal?.type === "turn.terminal");
        assert.equal(terminal.status, "completed");
        if (early || scenario === "between replies") {
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text.includes("Second result") &&
                event.turnItem.runId === RunId.make("run-antigravity-wake-1"),
            ),
          );
        }
        assert.lengthOf(opened.offers, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("projects update_steps calls as a task list", () =>
    Effect.gen(function* () {
      const { send, startTurn, command, usage, throughPromptSettled, throughTerminal } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 500 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "steps-1",
        title: "Run update_steps",
        kind: "other",
        status: "in_progress",
      });
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: "steps-1",
        rawInput: {
          steps: [
            { title: "First", status: "done" },
            { title: "Second", status: "in_progress" },
          ],
        },
      });
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: "steps-1",
        status: "completed",
      });
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Done", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Done" },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const events = yield* throughTerminal;
      const plan = events.findLast((event) => event.type === "plan.updated");
      if (plan?.plan.kind !== "todo_list") return assert.fail("Expected a task list");
      assert.deepEqual(
        plan.plan.steps.map((step) => [step.text, step.status]),
        [
          ["First", "completed"],
          ["Second", "running"],
        ],
      );
      const checklist = events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "todo_list",
      );
      assert.isTrue(
        checklist?.type === "turn_item.updated" && checklist.turnItem.status === "completed",
      );
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "steps-1",
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("shows the whole plan agy writes to a file as the plan card, once per turn", () =>
    Effect.gen(function* () {
      const { send, startTurn, command, usage, throughPromptSettled, throughTerminal } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 500 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const path = "/profile/brain/conversation/implementation_plan.md";
      const write = (
        toolCallId: string,
        status: "in_progress" | "completed" | "failed",
        newText: string,
      ) =>
        send({
          sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
          toolCallId,
          title: "File implementation_plan.md",
          kind: "edit",
          status,
          locations: [{ path }],
          rawInput: { ArtifactMetadata: { RequestFeedback: true, Summary: "Plan" }, Path: path },
          ...(status === "completed" ? { content: [{ type: "diff", path, newText }] } : {}),
          ...(status === "failed" ? { rawOutput: newText } : {}),
        });
      // Longer than what the chat keeps of a tool's data.
      const plan = `# Plan\n\n${"A detail.\n".repeat(2_000)}`;
      yield* write("plan-1", "in_progress", "");
      yield* write("plan-1", "completed", plan);
      yield* write("plan-2", "in_progress", "");
      yield* write("plan-2", "completed", `${plan}The last step.\n`);
      yield* write("plan-3", "in_progress", "");
      yield* write("plan-3", "failed", "target content not found in the file");
      // The end of a call need not repeat what it writes.
      yield* write("plan-4", "in_progress", "");
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: "plan-4",
        status: "completed",
        content: [{ type: "diff", path, oldText: null, newText: "# Plan B\n" }],
      });
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Done", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Please review the plan." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const events = yield* throughTerminal;
      const plans = new Map(
        events.flatMap((event) =>
          event.type === "plan.updated" ? [[event.plan.id, event.plan]] : [],
        ),
      );
      assert.deepEqual(
        [...plans.values()].map((shown) => [
          shown.kind === "proposed_plan" && shown.markdown,
          shown.status,
        ]),
        [[`${plan}The last step.`, "active"]],
      );
      const files = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "file_change" &&
        event.turnItem.status !== "running"
          ? [[event.turnItem.status, event.turnItem.diffStr]]
          : [],
      );
      assert.deepEqual(files[0], ["failed", "target content not found in the file"]);
      assert.lengthOf(files, 2);
      assert.equal(files[1]?.[0], "completed");
      assert.include(files[1]?.[1], "+# Plan B");
    }).pipe(Effect.provide(layerSession)),
  );

  function pendingWork(events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) {
    const items = new Map(
      events.flatMap((event) =>
        event.type === "turn_item.updated" ? [[event.turnItem.id, event.turnItem] as const] : [],
      ),
    );
    return derivePendingBackgroundWork({
      latestRun: { id: RunId.make("run-antigravity-wake-1"), ordinal: 1, status: "completed" },
      providerThreads: [],
      turnItems: [...items.values()],
    });
  }

  it.effect.each(["completed", "failed", "Stop"] as const)(
    "clears a command started after the turn settled on %s",
    (ending) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({}, { kind: "other", title: "Setup" });
        yield* opened.startTurn(1, false);
        const root = yield* opened.throughTerminal;
        assert.deepEqual(pendingWork(root), []);
        const turn = root.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") return assert.fail("the turn must start");

        const toolCallId = "call_detached";
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId,
          kind: "execute",
          title: "Run benchmark",
          rawInput: { CommandLine: "bench --samples 20" },
          status: "pending",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
        });
        const started = yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.sessionScoped === true &&
            event.turnItem.nativeItemRef?.nativeId === toolCallId,
        );
        const pending = pendingWork([...root, ...started]);
        assert.deepEqual(pending, [
          {
            taskId: toolCallId,
            description: "bench --samples 20",
            kind: "command",
            wakesAgent: true,
          },
        ]);
        assert.isTrue(backgroundWorkHoldsCompletion(pending));
        assert.lengthOf(opened.offers, 0);

        if (ending === "completed") {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: "call_other",
            kind: "execute",
            title: "Check benchmark setup",
            status: "completed",
          });
          assert.lengthOf(opened.offers, 1, "another result can still wake the agent");
        }
        if (ending === "Stop") {
          yield* opened.session.interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn.providerTurn.id,
            requestRuntimeRestart: true,
          });
          // A late native response after cancellation cannot reopen anything.
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
          });
          assert.equal(opened.cancels(), 1);
          assert.lengthOf(opened.offers, 0);
        } else {
          yield* opened.send({ sessionUpdate: "tool_call_update", toolCallId, status: ending });
          assert.lengthOf(opened.offers, 1);
        }
        const finished = yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.sessionScoped === true &&
            event.turnItem.nativeItemRef?.nativeId === toolCallId,
        );
        assert.deepInclude(finished.at(-1), {
          type: "turn_item.updated",
          sessionScoped: true,
        });
        const terminal = finished.at(-1);
        assert.equal(
          terminal?.type === "turn_item.updated" && terminal.turnItem.status,
          ending === "Stop" ? "interrupted" : ending,
        );
        assert.deepEqual(pendingWork([...root, ...started, ...finished]), []);
      }).pipe(Effect.provide(layerSession)),
  );

  // agy 1.5 reads a prompt sent mid-turn as a steer: it answers the running prompt end_turn and
  // goes on under the new one. session/cancel would end its running commands and subagents.
  it.effect("steers a running prompt with the next one and leaves its work running", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.13",
        holdsFirstPrompt: true,
      });
      const { session, providerThread, command, usage, send, startTurn, until } = opened;
      assert.isTrue(session.providerSession.capabilities.turns.supportsActiveSteering);
      yield* startTurn(1, false);
      const started = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const providerTurnId = started.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      // agy 1.5.13 acknowledges invoke_subagent at once; the subagent runs on by itself.
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_artist",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { Role: "Artist", Prompt: "Paint the scooter" },
      });

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Use opus subagents from now on",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [
        { type: "text", text: "Use opus subagents from now on" },
      ]);
      assert.isTrue(
        yield* Deferred.isDone(opened.prompts[0]!.released!),
        "the steered prompt frees the runtime for the steer",
      );
      // The steered prompt has answered end_turn; the turn must outlast the finalize debounce.
      yield* TestClock.adjust("10 seconds");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Switching to opus subagents." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...started, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Switching to opus subagents.");
      const finished = run.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  const editPermission = {
    sessionId: "mock-session-1",
    toolCall: {
      toolCallId: "call_edit",
      kind: "edit",
      title: "Edit a file outside the session workspace",
      status: "pending",
      locations: [{ path: "/other-workspace/script.py" }],
    },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  } as const;
  const monitorSteer = (
    opened: Effect.Success<ReturnType<typeof openSessionWithRunningCommand>>,
    providerTurnId: ProviderTurnId,
  ) =>
    opened.session.steerTurn({
      threadId: ThreadId.make("thread-antigravity-wake"),
      runId: RunId.make("run-antigravity-wake-1"),
      providerThread: opened.providerThread,
      providerTurnId,
      message: {
        messageId: MessageId.make("message-antigravity-wake-2"),
        text: "The monitor stopped.",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
      },
    });
  const runningTurnId = (
    opened: Effect.Success<ReturnType<typeof openSessionWithRunningCommand>>,
  ) =>
    opened
      .until((event) => event.type === "provider_turn.updated")
      .pipe(
        Effect.map((events) => {
          const turn = events.at(-1);
          assert(turn?.type === "provider_turn.updated");
          return turn.providerTurn.id;
        }),
      );

  const userSteer = (
    opened: Effect.Success<ReturnType<typeof openSessionWithRunningCommand>>,
    providerTurnId: ProviderTurnId,
    text = "Check the second file.",
  ) =>
    opened.session.steerTurn({
      threadId: ThreadId.make("thread-antigravity-wake"),
      runId: RunId.make("run-antigravity-wake-1"),
      providerThread: opened.providerThread,
      providerTurnId,
      message: {
        messageId: MessageId.make("message-steer-" + text),
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
    });

  it.effect("finishes each steer answer while agy holds the prompt for a background job", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.16",
        holdsFirstPrompt: true,
      });
      const { send, usage, until } = opened;
      const chunk = (text: string) =>
        send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      yield* opened.startTurn(1, false);
      const providerTurnId = yield* runningTurnId(opened);
      yield* opened.awaitFirstPrompt;
      const answers = ["It reads prod.yaml.", "It listens on port 8080."];
      for (const [index, answer] of answers.entries()) {
        yield* userSteer(opened, providerTurnId, index ? "Which port?" : "Which config?").pipe(
          Effect.forkScoped,
        );
        yield* until((event) => event.type === "steer.updated" && event.status === "pending");
        yield* chunk(answer);
        yield* send(usage);
        const events = yield* until((event) => event.type === "provider_turn.updated");
        assert.deepEqual(
          events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "completed"
              ? [event.turnItem.text]
              : [],
          ),
          [answer],
        );
      }
      // A spontaneous wake summary must not be appended to the second answer.
      yield* chunk("The job finished cleanly.");
      yield* send(usage);
      yield* send({ sessionUpdate: "tool_call_update", ...opened.command, status: "completed" });
      yield* opened.releaseSteer;
      const rest = yield* opened.throughTerminal;
      assert.deepEqual(
        rest.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.status === "completed"
            ? [event.turnItem.text]
            : [],
        ),
        ["The job finished cleanly."],
      );
      assert.deepInclude(rest.at(-1), { status: "completed" });
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("recognizes a quota notice at prompt end after closing a steer answer", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.16",
        holdsFirstPrompt: true,
      });
      yield* opened.startTurn(1, false);
      const providerTurnId = yield* runningTurnId(opened);
      yield* opened.awaitFirstPrompt;
      yield* userSteer(opened, providerTurnId);
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h33m33s.",
        },
      });
      yield* opened.send(opened.usage);
      yield* opened.releaseSteer;
      const terminal = (yield* opened.throughTerminal).at(-1);
      assert(terminal?.type === "turn.terminal");
      assert.equal(terminal.failure?.class, "usage_limit");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["1.5.13", "1.5.16"])(
    "places a user steer before the next tool-only step, ignoring the old tool result (%s)",
    (agentVersion) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({}, undefined, {
          agentVersion,
          holdsFirstPrompt: true,
        });
        const { startTurn, send, usage, until } = opened;
        const tool = (toolCallId: string, status: "in_progress" | "completed") =>
          ({
            sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
            toolCallId,
            kind: "execute",
            title: `run ${toolCallId}`,
            status,
            rawInput: { CommandLine: `run ${toolCallId}` },
          }) as const;

        yield* startTurn(1, false);
        const providerTurnId = yield* runningTurnId(opened);
        yield* opened.awaitFirstPrompt;
        yield* send(tool("call_step_1", "in_progress"));
        yield* userSteer(opened, providerTurnId);
        yield* send(usage);
        yield* send(tool("call_step_1", "completed"));
        yield* send(tool("call_step_2", "in_progress"));
        const events = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_step_2",
        );
        const sequence = events.flatMap((event) => {
          if (event.type === "steer.updated")
            return [event.atPromptStart ? "steer placed" : event.status];
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_step_1" &&
            event.turnItem.status === "completed"
          )
            return ["old tool finished"];
          return [];
        });
        assert.deepEqual(sequence, ["pending", "old tool finished", "steer placed"]);
        yield* send(tool("call_step_2", "completed"));
        yield* send({ sessionUpdate: "tool_call_update", ...opened.command, status: "completed" });
        yield* opened.releaseSteer;
        yield* opened.throughTerminal;
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([true, false])(
    "leaves a deferred user steer pending only on Stop (stop=%s)",
    (stop) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({}, undefined, {
          agentVersion: "1.5.13",
          holdsFirstPrompt: true,
          refuseFirstSteer: true,
          holdRefusal: true,
          cancelUpdates: [],
        });
        yield* opened.startTurn(1, false);
        const providerTurnId = yield* runningTurnId(opened);
        yield* opened.awaitFirstPrompt;
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking." },
        });
        const steering = yield* userSteer(opened, providerTurnId).pipe(
          Effect.flip,
          Effect.forkScoped,
        );
        const before = yield* opened.until((event) => event.type === "steer.updated");
        assert.deepInclude(before.at(-1), { status: "pending" });
        if (stop) {
          const interrupt = yield* opened.session
            .interruptTurn({ providerThread: opened.providerThread, providerTurnId })
            .pipe(Effect.forkScoped);
          yield* opened.awaitCancel;
          yield* opened.releaseRefusal;
          const rest = yield* opened.throughTerminal;
          assert.deepInclude(rest.at(-1), { status: "interrupted" });
          assert.isFalse(rest.some((event) => event.type === "steer.updated"));
          yield* Fiber.join(interrupt);
        } else {
          yield* opened.releaseRefusal;
          const rest = yield* opened.until((event) => event.type === "steer.updated");
          assert.deepInclude(rest.at(-1), { status: "completed", unconfirmed: true });
        }
        const rejection = yield* Fiber.join(steering);
        assert.equal(rejection._tag, "ProviderAdapterSteerRunUnsupportedError");
        assert.lengthOf(opened.acceptedPrompts, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("retains the process when a steer finishes before the superseded RPC", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.13",
        holdsFirstPrompt: true,
        keepSupersededPromptOpen: true,
      });
      const pending = opened.session.hasPendingBackgroundWork!;
      assert.isFalse(yield* pending);
      yield* opened.startTurn(1, false);
      const providerTurnId = yield* runningTurnId(opened);
      yield* opened.awaitFirstPrompt;
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        ...opened.command,
        status: "completed",
        rawOutput: { output: "Finished", exit_code: 0 },
      });
      const steer = yield* monitorSteer(opened, providerTurnId).pipe(Effect.forkScoped);
      yield* opened.awaitSteerSent;
      yield* opened.releaseSteer;
      yield* Fiber.join(steer);
      const terminal = (yield* opened.throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.isTrue(yield* pending);
      yield* opened.runtimeDies;
      assert.isFalse(yield* pending);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("names the whole command on the card that asks to approve it", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.13",
        holdsFirstPrompt: true,
        runtimeMode: "approval-required",
      });
      yield* opened.startTurn(1, false);
      yield* opened.awaitFirstPrompt;
      const command = `rm -rf build && pnpm build ${"--filter web ".repeat(1_000)}--prod`;
      yield* opened
        .requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "call_build",
              kind: "execute",
              title: "rm -rf build",
              rawInput: { CommandLine: command, toolSummary: "build again" },
              status: "pending",
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
          { requestId: "permission-1", method: "session/request_permission" },
        )
        .pipe(Effect.forkScoped);
      const asked = (yield* opened.until(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
      )).at(-1);
      assert.equal(
        asked?.type === "turn_item.updated" &&
          asked.turnItem.type === "approval_request" &&
          asked.turnItem.prompt,
        command,
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // agy refuses a prompt sent while its running prompt waits for a permission answer.
  it.effect("hands back an agy steer refusal without failing the original turn", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.13",
        holdsFirstPrompt: true,
        refuseFirstSteer: true,
      });
      const { command, send, startTurn } = opened;
      yield* startTurn(1, false);
      const providerTurnId = yield* runningTurnId(opened);
      yield* opened.awaitFirstPrompt;
      const refused = yield* monitorSteer(opened, providerTurnId).pipe(Effect.flip);
      assert.deepInclude(refused, {
        _tag: "ProviderAdapterSteerRunUnsupportedError",
        refused: true,
      });
      const beforeCompletion = yield* opened.drainEvents;
      assert.isFalse(beforeCompletion.some((event) => event.type === "turn.terminal"));
      // The original prompt still owns the turn, so its next request is answered there.
      const permission = yield* opened.requestPermission(editPermission, {
        requestId: "permission-after-steer",
        method: "session/request_permission",
      });
      assert.deepEqual(permission, { outcome: { outcome: "selected", optionId: "allow" } });
      assert.isEmpty(opened.offers, "the request is answered on the original turn");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command finished.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The original reply finished." },
      });
      yield* send(opened.usage);
      yield* opened.finishFirstPrompt;
      const terminal = (yield* opened.throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");

      // The orchestrator queues the same message as the next turn.
      yield* startTurn(2, false, "The monitor stopped.");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I received the monitor update." },
      });
      yield* opened.releaseSteer;
      const followUp = (yield* opened.throughTerminal).at(-1);
      assert.equal(followUp?.type === "turn.terminal" && followUp.status, "completed");
      const message = [{ type: "text", text: "The monitor stopped." }] as const;
      assert.deepEqual(
        opened.prompts.slice(1).map(({ prompt }) => prompt),
        [message, message],
      );
      assert.deepEqual(opened.acceptedPrompts.slice(1), [message]);
      assert.equal(opened.cancels(), 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends the turn as interrupted when Stop lands before agy's steer refusal", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.13",
        holdsFirstPrompt: true,
        refuseFirstSteer: true,
        holdRefusal: true,
        // agy answers the cancelled original prompt.
        cancelUpdates: [],
      });
      yield* opened.startTurn(1, false);
      const providerTurnId = yield* runningTurnId(opened);
      yield* opened.awaitFirstPrompt;
      const steering = yield* monitorSteer(opened, providerTurnId).pipe(
        Effect.exit,
        Effect.forkScoped,
      );
      yield* opened.awaitSteerSent;
      const stop = yield* opened.session
        .interruptTurn({ providerThread: opened.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* opened.awaitCancel;
      yield* opened.releaseRefusal;
      // Ends without the interrupt's 10 s acknowledgement timeout.
      const terminal = (yield* opened.throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
      yield* Fiber.join(stop);
      yield* Fiber.join(steering);
    }).pipe(Effect.provide(layerSession)),
  );

  // The prompt already returned and a backgrounded command holds the run open.
  it.effect("steers a run held open by a backgrounded command without stopping it", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 }, undefined, {
        agentVersion: "1.5.13",
        holdsFirstPrompt: false,
      });
      const { session, providerThread, command, usage, send, startTurn, until } = opened;
      yield* startTurn(1, false);
      const prompt = yield* opened.throughPromptSettled;
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* TestClock.adjust("10 minutes");

      const steering = yield* session
        .steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-steer"),
            text: "Also check the footnotes",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.forkScoped);
      yield* opened.awaitSteerSent;
      assert.equal(opened.cancels(), 0, "a steer must not cancel the running command");
      assert.lengthOf(opened.prompts, 2);
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I'll have the footnotes checked too." },
      });
      // Past a settled prompt, agy's first update shows it took the steer.
      yield* Fiber.join(steering);
      yield* send(usage);
      yield* opened.releaseSteer;
      // The steer's reply is in; the command still holds the run.
      yield* TestClock.adjust("10 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The fetch finished." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = [...prompt, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminals = run.filter((event) => event.type === "turn.terminal");
      assert.lengthOf(terminals, 1, "the steer and the command end in one run");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "I'll have the footnotes checked too.");
      assert.include(JSON.stringify(run), "The fetch finished.");
      assert.lengthOf(opened.offers, 0, "nothing ran after the run");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("hands a prompt-steer back as unsupported when the turn already ended", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.13",
        holdsFirstPrompt: false,
      });
      const { session, providerThread } = opened;
      const error = yield* session
        .steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId: ProviderTurnId.make("provider-turn:ended"),
          message: {
            messageId: MessageId.make("message-antigravity-steer-ended"),
            text: "Try this next",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterSteerRunUnsupportedError");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([false, true])(
    "dispatches a steer while a promptless wake reply streams (background work=%s)",
    (hasBackgroundWork) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({}, undefined, {
          agentVersion: "1.5.14",
          holdsFirstPrompt: false,
          wakeSteerOnWire: true,
        });
        const { session, providerThread, startTurn, until, mockRequest } = opened;
        const assistantItem = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? event.turnItem
            : undefined;
        const toolCallId = "call_second_command";
        const notify = (update: EffectAcpSchema.SessionUpdate) =>
          mockRequest("_test/emit-update", { sessionId: "mock-session-1", update });
        const updateBackground = (status: "in_progress" | "completed") =>
          notify({
            sessionUpdate: "tool_call_update",
            toolCallId,
            kind: "execute",
            title: "Second background command",
            status,
            rawInput: { CommandLine: "echo benchmark", WaitMsBeforeAsync: 10_000 },
          });
        const backgroundItem = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === toolCallId
            ? event.turnItem
            : undefined;
        yield* startTurn(1, false);
        yield* opened.throughTerminal;
        yield* mockRequest("_test/complete-antigravity-command");
        const offer = yield* opened.awaitOffer;
        yield* offer.dispatchIfCurrent!(Effect.void);
        yield* startTurn(2, true);
        if (hasBackgroundWork) {
          yield* updateBackground("in_progress");
          yield* until((event) => backgroundItem(event)?.status === "running");
        }
        yield* notify({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "WAKE_BEGIN " },
        });
        const wake = yield* until(
          (event) => assistantItem(event)?.text.includes("WAKE_BEGIN") === true,
        );
        const wakeFirstItem = assistantItem(wake.at(-1)!)!;
        const providerTurnId = wakeFirstItem.providerTurnId!;
        const runId = RunId.make("run-antigravity-wake-2");
        assert.equal(wakeFirstItem.runId, runId);
        assert.lengthOf(opened.prompts, 1, "the wake attaches without opening a prompt");

        const steering = yield* session
          .steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId,
            providerThread,
            providerTurnId,
            message: {
              messageId: MessageId.make("message-wake-steer"),
              text: "Reply to the new prompt",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          })
          .pipe(Effect.forkScoped);
        yield* opened.awaitSteerSent;
        assert.lengthOf(opened.prompts, 2, "the new prompt went out before the wake ended");
        assert.equal(opened.cancels(), 0);

        yield* mockRequest("_test/finish-antigravity-wake");
        // Usage closes the answer even though the prompt response is still held.
        const replies = yield* until((event) => {
          const item = assistantItem(event);
          return item?.text === "STEERED" && item.status === "completed";
        });
        yield* Fiber.join(steering);
        const wakeFinished = replies.find((event) => {
          const item = assistantItem(event);
          return item?.text === "WAKE_BEGIN WAKE_END" && item.status === "completed";
        });
        assert.isDefined(wakeFinished);
        assert.equal(assistantItem(wakeFinished!)!.id, wakeFirstItem.id);
        const steered = assistantItem(replies.at(-1)!)!;
        assert.equal(steered.runId, runId);
        assert.equal(steered.providerTurnId, providerTurnId);
        assert.notEqual(steered.id, wakeFirstItem.id);
        yield* TestClock.adjust("3 minutes");
        const beforeResponse = [...replies, ...(yield* opened.drainEvents)];
        assert.isFalse(beforeResponse.some((event) => event.type === "turn.terminal"));

        yield* mockRequest("_test/finish-antigravity-steer");
        if (hasBackgroundWork) {
          yield* opened.awaitBackgroundHold;
          yield* TestClock.adjust("3 seconds");
          const afterResponse = yield* opened.drainEvents;
          assert.isFalse(afterResponse.some((event) => event.type === "turn.terminal"));
          assert.isFalse(afterResponse.some((event) => assistantItem(event)?.id === steered.id));
          yield* updateBackground("completed");
          yield* until((event) => backgroundItem(event)?.status === "completed");
          yield* notify({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "The second command finished." },
          });
          yield* notify({ ...opened.usage, used: 12_345 });
          yield* until(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.contextUsage?.usedTokens === 12_345,
          );
          yield* TestClock.adjust("3 seconds");
        }
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.deepInclude(terminal, {
          type: "turn.terminal",
          status: "completed",
          providerTurnId,
        });
        assert.equal(opened.cancels(), 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("fails a prompt-steer promptly when prompt dispatch fails", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.13",
        holdsFirstPrompt: true,
        failSteerBeforeDispatch: true,
      });
      const { session, providerThread, command, startTurn, until } = opened;
      yield* startTurn(1, false);
      const started = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const providerTurnId = started.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      const result = yield* session
        .steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-steer-fail"),
            text: "Change approach",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps interrupt-and-restart steering on runtimes older than 1.5", () =>
    Effect.gen(function* () {
      const { session } = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.4.12",
        holdsFirstPrompt: false,
      });
      assert.isFalse(session.providerSession.capabilities.turns.supportsActiveSteering);
    }).pipe(Effect.provide(layerSession)),
  );

  // agy's own `schedule` tool stays in progress until its timer fires (measured on agy 1.5.13),
  // then the agent wakes and replies with no prompt open.
  it.effect("keeps the session for a native schedule timer and continues when it fires", () =>
    Effect.gen(function* () {
      const { session, command, usage, offers, send, startTurn, throughTerminal } =
        yield* openSessionWithRunningCommand(
          { DurationSeconds: 3600, Prompt: "An hour has passed. Check the deploy." },
          { kind: "other", title: "Run schedule" },
        );
      yield* startTurn(1, false);
      const promptEvents = yield* throughTerminal;
      const promptTerminal = promptEvents.at(-1);
      assert.equal(promptTerminal?.type === "turn.terminal" && promptTerminal.status, "completed");
      const timer = promptEvents.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(timer?.type === "turn_item.updated" && timer.turnItem.status, "running");
      yield* TestClock.adjust("61 minutes");
      assert.isTrue(
        yield* session.hasPendingBackgroundWork!,
        "a pending timer must keep the agent process",
      );

      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: command.toolCallId,
        status: "completed",
      });
      assert.lengthOf(offers, 1, "the timer must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The deploy finished." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const continued = yield* throughTerminal;
      const continuedTerminal = continued.at(-1);
      assert.equal(
        continuedTerminal?.type === "turn.terminal" && continuedTerminal.status,
        "completed",
      );
      assert.isTrue(
        continued.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2"),
        ),
        "the reply belongs to the continuation run",
      );
      const doneTimer = continued.find(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isTrue(
        doneTimer?.type === "turn_item.updated" && doneTimer.turnItem.status === "completed",
      );
      assert.equal(
        doneTimer?.type === "turn_item.updated" && doneTimer.turnItem.runId,
        RunId.make("run-antigravity-wake-1"),
      );
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
      assert.lengthOf(offers, 1, "one timer is one run");
    }).pipe(Effect.provide(layerSession)),
  );

  // agy's own schema wants the seconds as text and accepts a number too (changelog of 1.1.10).
  it.effect("keeps the session for a timer whose length agy sends as text", () =>
    Effect.gen(function* () {
      const { session, command, startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        { DurationSeconds: "3600", Prompt: "An hour has passed. Check the deploy." },
        { kind: "other", title: "Run schedule" },
      );
      yield* startTurn(1, false);
      const timer = (yield* throughTerminal).flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === command.toolCallId
          ? [event.turnItem]
          : [],
      );
      assert.deepInclude(timer.at(-1), { status: "running", title: "Set timer" });
      yield* TestClock.adjust("31 minutes");
      assert.isTrue(yield* session.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerSession)),
  );

  // A repeating schedule has no end of its own: each firing wakes the agent while the call stays open.
  it.effect("shows what the agent writes at each firing of a repeating schedule", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, throughTerminal } =
        yield* openSessionWithRunningCommand(
          { CronExpression: "*/30 * * * *", Prompt: "Check the deploy." },
          { kind: "other", title: "Run schedule" },
        );
      yield* startTurn(1, false);
      const card = (yield* throughTerminal).findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(card?.type === "turn_item.updated" && card.turnItem.status, "completed");
      for (const firing of [1, 2]) {
        yield* TestClock.adjust("30 minutes");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Check ${firing}: still deploying.` },
        });
        assert.lengthOf(offers, firing, "each firing wakes the thread once");
        yield* offers[firing - 1]!.dispatchIfCurrent!(Effect.void);
        yield* startTurn(firing + 1, true);
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const events = yield* throughTerminal;
        assert.include(JSON.stringify(events), `Check ${firing}: still deploying.`);
        assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "completed" });
      }
    }).pipe(Effect.provide(layerSession)),
  );

  // The composer reads a workspace's own command list before the account-wide one.
  it.effect("reports a thread session's native commands with its workspace", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({});
      assert.deepEqual(yield* Queue.take(opened.reportedCommands), {
        names: ["plan", "logout"],
        cwd: process.cwd(),
      });
    }).pipe(Effect.provide(layerSession)),
  );

  // The timer lives in the agy process, so it never fires once the process is gone.
  it.effect("ends a pending schedule timer's card when the agent exits", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        { DurationSeconds: 3600, Prompt: "An hour has passed. Check the deploy." },
        { kind: "other", title: "Run schedule" },
      );
      yield* opened.startTurn(1, false);
      yield* opened.throughTerminal;
      assert.isTrue(yield* opened.session.hasPendingBackgroundWork!);

      yield* opened.runtimeDies;
      const card = (yield* opened.restAfterStreamEnds).findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
      );
      assert.equal(card?.type === "turn_item.updated" && card.turnItem.status, "failed");
      assert.equal(
        card?.type === "turn_item.updated" && card.turnItem.runId,
        RunId.make("run-antigravity-wake-1"),
      );
      assert.isFalse(yield* opened.session.hasPendingBackgroundWork!);
      assert.lengthOf(opened.offers, 0, "a dead timer wakes nothing");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("stops a native timer that outlived an older prompt", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        { DurationSeconds: 1800, Prompt: "Check progress" },
        { kind: "other", title: "Run schedule" },
        { agentVersion: "1.5.13", holdsFirstPrompt: false },
      );
      yield* opened.startTurn(1, false);
      const initial = yield* opened.throughTerminal;
      const turn = initial.find((event) => event.type === "provider_turn.updated");
      if (turn === undefined) return assert.fail("Expected a native provider turn");
      yield* opened.session.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: turn.providerTurn.id,
        requestRuntimeRestart: true,
      });
      const stopped = yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId &&
          event.turnItem.status === "interrupted",
      );
      assert.include(stopped.at(-1), { sessionScoped: true });
      assert.equal(opened.cancels(), 1);
      assert.isFalse(yield* opened.session.hasPendingBackgroundWork!);
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        toolCallId: opened.command.toolCallId,
        status: "completed",
      });
      assert.lengthOf(opened.offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  // agy sets `IsDaemon` on a command it does not wait for. When it exits, the agent replies
  // with no prompt open.
  it.effect("continues in one run when a finished daemon wakes the agent", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, throughTerminal, requestPermission, until } =
        yield* openSessionWithRunningCommand({ IsDaemon: true, WaitMsBeforeAsync: 500 });
      yield* startTurn(1, false);
      const prompt = yield* throughTerminal;
      const promptTerminal = prompt.at(-1);
      assert.equal(promptTerminal?.type === "turn.terminal" && promptTerminal.status, "completed");
      assert.deepEqual(pendingWork(prompt), [
        {
          taskId: command.toolCallId,
          description: command.title,
          kind: "command",
          wakesAgent: true,
        },
      ]);

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      const finishedBeforeWake = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          event.turnItem.status === "completed",
      );
      assert.deepEqual(pendingWork([...prompt, ...finishedBeforeWake]), []);
      // The agent can ask before the app has started the continuation run.
      const followUp = { toolCallId: "call_analyze", kind: "execute", title: "node analyze.mjs" };
      const permission = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { ...followUp, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "permission-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      assert.deepEqual(yield* Fiber.join(permission), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      // The model took 6.7 s to answer the finished command; the run must outlast that silence.
      yield* TestClock.adjust("10 seconds");
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "completed" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const continued = yield* throughTerminal;
      const continuedTerminal = continued.at(-1);
      assert.equal(
        continuedTerminal?.type === "turn.terminal" && continuedTerminal.status,
        "completed",
      );
      assert.isTrue(
        continued.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2"),
        ),
        "the reply belongs to the continuation run",
      );
      const finished = [...finishedBeforeWake, ...continued].flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === command.toolCallId
          ? [{ status: event.turnItem.status, runId: event.turnItem.runId }]
          : [],
      );
      // The result was already delivered before attach. A second copy would
      // move the daemon to the run that got its reply.
      assert.deepEqual(finished, [
        { status: "completed", runId: RunId.make("run-antigravity-wake-1") },
      ]);
      assert.lengthOf(offers, 1, "one wake is one run");
    }).pipe(Effect.provide(layerSession)),
  );

  // Frames as agy 1.5.11 sent them for `run_command` with `WaitMsBeforeAsync`: the prompt returns
  // end_turn while the command runs, and the agent replies when the command finishes.
  // A command whose terminal update never arrives would hold the run in Working forever with
  // an empty pending list and a finished reply above Stop.
  it.effect("settles a silent background command after the post-settle hold timeout", () =>
    Effect.gen(function* () {
      const { command, offers, startTurn, drainEvents, session, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;

      // A running tool keeps the inactivity watchdog re-armed, so 20 silent minutes do not
      // settle this run on their own.
      yield* TestClock.adjust("20 minutes");
      yield* TestClock.adjust("11 minutes");
      const run = yield* drainEvents;
      const terminal = run.find((event) => event.type === "turn.terminal");
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "completed",
        "the bounded hold finalizes the turn instead of leaving it running forever",
      );
      assert.equal(terminal?.type === "turn.terminal" && terminal.failure, null);
      assert.lengthOf(offers, 0, "a silent command produces no wake on its own");
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
      const commandItem = [...prompt, ...run].findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isTrue(
        commandItem?.type === "turn_item.updated" && commandItem.turnItem.status === "completed",
        "the silent command is no longer left as live activity on a settled run",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an unanswered question open past the command hold bound", () =>
    Effect.gen(function* () {
      const { command, usage, send, startTurn, until, throughPromptSettled, requestPermission } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const question = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "interaction_1", kind: "other", title: "Which port?" },
          options: [
            { optionId: "3000", name: "3000", kind: "allow_once" },
            { optionId: "8080", name: "8080", kind: "allow_once" },
          ],
        },
        { requestId: "question-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("31 minutes");
      yield* Fiber.interrupt(question);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(JSON.stringify(run), "Here is the chart.", "the question kept the run open");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the run open while a command the agent waits for still runs", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      // Progress keeps a command past the post-settle hold bound, which counts silence only.
      for (const minute of [10, 20, 30]) {
        yield* TestClock.adjust("10 minutes");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: `fetched ${minute} pages` },
        });
      }
      yield* TestClock.adjust("10 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Here is the chart.", "the reply is part of the run");
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  // Live on agy 1.5.13 (thread sshcode-daily-health, 2026-11-20): the agent said it was waiting
  // for the command, the command finished, and agy woke the agent with its output. agy reports
  // usage after every model step; the wake's first step was thinking plus a tool call, so the
  // agent was still at work when that usage arrived and went quiet while the tool ran.
  it.effect("keeps a held run open while the agent works on a finished command's output", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Waiting for the test run." },
      });
      yield* send(usage);
      yield* TestClock.adjust("1 minute");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Tests passed.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "The run passed; fix the next file." },
      });
      yield* send(usage);
      yield* TestClock.adjust("30 seconds");
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_edit",
        kind: "edit",
        title: "Edit ProjectionStore.ts",
        status: "completed",
      });
      yield* send(usage);
      yield* TestClock.adjust("20 seconds");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Fixed and verified." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.isTrue(
        run.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_edit" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-1"),
        ),
        "the agent's follow-up work belongs to the held run",
      );
      assert.include(JSON.stringify(run), "Fixed and verified.");
      assert.lengthOf(offers, 0, "the held run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  // agy can end a step with text and then take another by itself, 4 to 6 seconds later on
  // 2026-11-21. A run that ends on such a quiet spell says another may follow.
  it.effect("says the agent may continue a held run that ends on a quiet spell", () =>
    Effect.gen(function* () {
      const { command, usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Tests passed.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Finalizing the second commit." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const terminal = (yield* until((event) => event.type === "turn.terminal")).at(-1);
      assert.deepInclude(terminal, {
        type: "turn.terminal",
        status: "completed",
        continuationExpected: true,
      });
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    // session/cancel ends the agent's commands, so only Stop may send it.
    { ending: "Stop", cancels: 1, status: "interrupted" },
    { ending: "a new message", cancels: 0, status: "interrupted" },
    { ending: "the agent exiting", cancels: 0, status: "failed" },
  ] as const)(
    "ends a run held open by a running command on $ending",
    ({ ending, cancels, status }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        const started = yield* opened.throughPromptSettled;
        const turn = started.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") return assert.fail("the turn must start");
        if (ending === "the agent exiting") {
          yield* opened.runtimeDies;
        } else {
          yield* opened.session.interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn.providerTurn.id,
            ...(ending === "Stop" ? { requestRuntimeRestart: true } : {}),
          });
        }
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, status);
        assert.equal(opened.cancels(), cancels);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("Antigravity question options", () => {
  it("keeps the question card to the agent's own options so a typed answer cannot be sent", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_2", [
        { optionId: "opt-main", name: "main", kind: "allow_once" },
        { optionId: "opt-dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.strictEqual(question?.question.allowCustomAnswer, false);
    assert.deepEqual(
      question?.question.options.map((option) => option.value),
      ["opt-main", "opt-dev"],
    );
    assert.deepEqual(question?.respond({ interaction_2: "opt-dev" }), {
      outcome: { outcome: "selected", optionId: "opt-dev" },
    });
  });
});

describe("AntigravityAdapterV2 subagent reads", () => {
  it.effect("completes a read T3 served when the agent later fails it with a step error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* Crypto.Crypto;
      const mockAgentPath = acpMockAgentPath;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-outside-",
      });
      const served = path.join(workspace, "served.ts");
      yield* fileSystem.writeFileString(served, "export {};");
      const denied = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(denied, "secret");
      const unseen = path.join(workspace, "unseen.ts");
      const retried = path.join(workspace, "retried.ts");
      const stepError = 'Model produced invalid output. ("model output error")';
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-subagent-reads-test");
      const threadId = ThreadId.make("thread-antigravity-subagent-reads");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              // agy_acp_server announces a subagent's client_view_file on the parent session,
              // never completes it, then fails every open call with the next step error.
              prompt: () =>
                Effect.gen(function* () {
                  if (sessionUpdate === undefined || readTextFile === undefined) {
                    return yield* Effect.die("the adapter must handle updates and reads");
                  }
                  const send = sessionUpdate;
                  const handleRead = readTextFile;
                  const update = (update: EffectAcpSchema.SessionUpdate) =>
                    send(
                      normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                    );
                  // The agent's own view_file never reaches T3, so it must not take a served read.
                  const reads = [
                    ["call_native", served, "Running view_file"],
                    ["call_served", served, "Running client_view_file"],
                    ["call_missing", retried, "Running client_view_file"],
                    ["call_retried", retried, "Running client_view_file"],
                    ["call_denied", denied, "Running client_view_file"],
                    ["call_unseen", unseen, "Running client_view_file"],
                  ] as const;
                  for (const [toolCallId, target, title] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title,
                      kind: "read",
                      status: "in_progress",
                      rawInput: { absolute_path: target },
                      locations: [{ path: target }],
                    });
                  }
                  const serve = (target: string) =>
                    handleRead(
                      { sessionId: "subagent-conversation", path: target },
                      { requestId: `read-${target}`, method: "fs/read_text_file" },
                    ).pipe(Effect.exit);
                  yield* serve(served);
                  yield* serve(retried);
                  yield* fileSystem.writeFileString(retried, "export {};").pipe(Effect.orDie);
                  yield* serve(retried);
                  yield* serve(denied);
                  for (const [toolCallId] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "failed",
                      rawOutput: stepError,
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        // @effect-diagnostics-next-line effectSucceedWithVoid:off - This optional result requires undefined, not the wider void type.
        defaultModel: Effect.succeed(undefined),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-subagent-reads"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-subagent-reads"),
          title: "Antigravity subagent reads",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: workspace,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-subagent-reads"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-subagent-reads"),
        rootNodeId: NodeId.make("node-antigravity-subagent-reads"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-subagent-reads"),
          text: "review the codebase",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const read = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? { status: event.turnItem.status, output: event.turnItem.output }
          : undefined;
      };

      const firstEvent = (nativeId: string, status: string) =>
        events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId &&
            event.turnItem.status === status,
        );
      // T3 completes a served read itself instead of leaving it running until the flush.
      assert.isAbove(firstEvent("call_served", "completed"), -1);
      assert.isBelow(firstEvent("call_served", "completed"), firstEvent("call_native", "failed"));
      const failed = { status: "failed" as const, output: stepError };
      assert.deepEqual(read("call_served"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_retried"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_native"), failed);
      assert.deepEqual(read("call_missing"), failed);
      assert.deepEqual(read("call_denied"), failed);
      assert.deepEqual(read("call_unseen"), failed);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 session open", () => {
  it.effect.each([
    {
      name: "browser sign-in",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
        cause: undefined,
      }),
      requiresSignIn: true,
    },
    {
      name: "ACP authentication required",
      cause: EffectAcpErrors.AcpRequestError.authRequired(),
      requiresSignIn: true,
    },
    {
      name: "transport failure",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: "Connection closed",
        cause: undefined,
      }),
      requiresSignIn: undefined,
    },
  ] as const)("classifies $name during session open", ({ cause, requiresSignIn }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-sign-in-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: () => Effect.fail(cause),
        withProcess: (_stop, task) => task,
        // @effect-diagnostics-next-line effectSucceedWithVoid:off - This optional result requires undefined, not the wider void type.
        defaultModel: Effect.succeed(undefined),
      });
      const threadId = ThreadId.make("thread-antigravity-sign-in");
      const error = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-sign-in"),
          modelSelection: { instanceId, model: "gemini-test-low" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn,
        requiresSignIn,
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 compaction", () => {
  // agy 1.5.13 advertises `/compact`; older runtimes treated it as ordinary model input.
  it.effect.each([true, false])(
    "compacts only when the session advertises /compact (%s)",
    (advertised) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* Crypto.Crypto;
        const mockAgentPath = acpMockAgentPath;
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-compact-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const instanceId = ProviderInstanceId.make("antigravity-compaction-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AVAILABLE_COMMANDS: advertised ? "compact" : "",
                  T3_ACP_COMPACTION_PROMPT_ORDINALS: "1",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
          withProcess: (_stop, task) => task,
          // @effect-diagnostics-next-line effectSucceedWithVoid:off - This optional result requires undefined, not the wider void type.
          defaultModel: Effect.succeed(undefined),
        });
        const threadId = ThreadId.make("thread-antigravity-compaction");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-compaction"),
          modelSelection,
          runtimePolicy,
        });
        const compactThread = session.compactThread;
        assert.isDefined(compactThread);
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
        });
        if (advertised) {
          yield* compactThread!(turnInput);
          assert.isTrue(
            session
              .advertisedCommandNames?.(providerThread.nativeThreadRef!.nativeId!)
              ?.has("compact"),
          );
          assert.isUndefined(session.advertisedCommandNames?.("unrelated-native-session"));
          const events = yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "compaction" &&
                event.turnItem.status === "completed",
            ),
          );
        } else {
          const error = yield* compactThread!(turnInput).pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        }
        const prompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: unknown } })
          .filter((request) => request.method === "session/prompt")
          .map((request) => request.params?.prompt);
        assert.deepEqual(prompts, advertised ? [[{ type: "text", text: "/compact" }]] : []);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 quota stops", () => {
  const ultraNotice =
    "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h33m33s.\n";
  const chunk = (text: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
  const read: EffectAcpSchema.SessionUpdate = {
    sessionUpdate: "tool_call",
    toolCallId: "call_read",
    title: "Read package.json",
    kind: "read",
    status: "completed",
  };
  const usage: EffectAcpSchema.SessionUpdate = {
    sessionUpdate: "usage_update",
    used: 9000,
    size: 1048576,
  };

  /** One turn whose prompt streams `updates`, then ends on `stopReason`. */
  const runTurn = Effect.fn("runAntigravityQuotaTurn")(function* (
    updates: ReadonlyArray<EffectAcpSchema.SessionUpdate>,
    stopReason: "end_turn" | "refusal" = "end_turn",
  ) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Crypto.Crypto;
    const mockAgentPath = acpMockAgentPath;
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    const instanceId = ProviderInstanceId.make("antigravity-quota-test");
    const threadId = ThreadId.make("thread-antigravity-quota");
    const adapter = yield* makeAntigravityAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      makeRuntime: (input) =>
        makeAntigravityAcpRuntime({
          ...input,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: input.cwd,
            env: { T3_ACP_ANTIGRAVITY: "1" },
          },
        }).pipe(
          Effect.provideService(Crypto.Crypto, crypto),
          Effect.map((runtime): RuntimeService => ({
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdate = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            prompt: (_payload, promptOptions) =>
              Effect.gen(function* () {
                if (promptOptions?.dispatched !== undefined) {
                  yield* Deferred.succeed(promptOptions.dispatched, undefined);
                }
                for (const update of updates) {
                  if (sessionUpdate === undefined) {
                    return yield* Effect.die("the adapter must handle session updates");
                  }
                  yield* sessionUpdate(
                    normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                  );
                }
                return { stopReason };
              }),
          })),
        ),
      withProcess: (_stop, task) => task,
      // @effect-diagnostics-next-line effectSucceedWithVoid:off - This optional result requires undefined, not the wider void type.
      defaultModel: Effect.succeed(undefined),
    });
    const modelSelection = { instanceId, model: "gemini-test-low" } as const;
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-antigravity-quota"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
    // The test clock stands still, so this is also when the prompt ends.
    const now = yield* DateTime.now;
    yield* session.startTurn(
      makeTurnInput({ threadId, providerThread, instanceId, modelSelection, runtimePolicy, now }),
    );
    const events = yield* session.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
    const terminal = events.at(-1);
    if (terminal?.type !== "turn.terminal") return yield* Effect.die("the turn must end");
    return { terminal, now };
  });

  it.effect.each([
    // The managed runtime ends the prompt on `refusal` after its own notice. It rounds the
    // wait down, so the reset is the end of its last minute.
    {
      name: "the managed runtime's refusal",
      text: "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 4 hours, 33 minutes.",
      stopReason: "refusal",
      wait: { hours: 4, minutes: 34 },
    },
    // The agy CLI passes on Google's notice as the reply and ends the prompt on `end_turn`.
    {
      name: "the CLI's Ultra notice",
      text: ultraNotice,
      stopReason: "end_turn",
      wait: { hours: 4, minutes: 33, seconds: 33 },
    },
    {
      name: "the CLI's Pro notice",
      text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h24m31s.\nError ID: 4deb0bab-0266-4e73-b09c-9832e171ca9a-339",
      stopReason: "end_turn",
      wait: { hours: 1, minutes: 24, seconds: 31 },
    },
  ] as const)(
    "fails $name as a usage limit with the reported reset time",
    ({ text, stopReason, wait }) =>
      Effect.gen(function* () {
        const { terminal, now } = yield* runTurn([read, chunk(text), usage], stopReason);
        assert.equal(terminal.status, "failed");
        assert.deepEqual(terminal.failure, {
          class: "usage_limit",
          message: text.trim(),
          summary:
            "The provider’s quota is exhausted, so wait for it to reset or choose another provider.",
          code: "antigravity_quota",
          retryable: false,
          resetAt: DateTime.formatIso(DateTime.add(now, wait)),
        });
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each([
    {
      name: "quotes the notice in its answer",
      updates: [
        chunk(
          `Antigravity answers "${ultraNotice.trim()}" once the shared window is spent, so the run looks finished.`,
        ),
      ],
    },
    {
      name: "works on after the notice",
      updates: [chunk(ultraNotice), usage, read, chunk("Retried on Gemini; the tests pass.")],
    },
    {
      name: "quotes the media-limit warning in its answer",
      updates: [
        chunk(
          `agy printed "⚠ agent executor error: generating and executing: resolving message[205] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824" earlier.`,
        ),
      ],
    },
  ])("completes a turn whose agent $name", ({ updates }) =>
    Effect.gen(function* () {
      const { terminal } = yield* runTurn([...updates, usage]);
      assert.equal(terminal.status, "completed");
      assert.isNull(terminal.failure);
      // It ended on its prompt's response, so nothing more follows by itself.
      assert.notProperty(terminal, "continuationExpected");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  // agy 1.5.31 after real tools: its whole reply is the warning, on an ordinary end_turn.
  it.effect("fails agy's media-limit reply and retires the session it ran on", () =>
    Effect.gen(function* () {
      const { terminal } = yield* runTurn([
        read,
        chunk(
          "\n⚠ agent executor error: generating and executing: resolving message[205] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824\n",
        ),
        usage,
      ]);
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.threadDisposition, "broken");
      assert.deepInclude(terminal.failure, {
        class: "provider_error",
        code: ANTIGRAVITY_MEDIA_LIMIT_CODE,
        retryable: false,
      });
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 session resume and restart", () => {
  it.effect("reads the saved conversation after a restart without taking it for new work", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const crypto = yield* Crypto.Crypto;
      const instanceId = ProviderInstanceId.make("antigravity-restart-history-test");
      const threadId = ThreadId.make("thread-antigravity-restart-history");
      const nativeId = "saved-session";
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const text = (content: string) => ({ type: "text", text: content }) as const;
      // agy replays the whole conversation and marks none of it as a replay.
      const history: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
        { sessionUpdate: "user_message_chunk", content: text("An earlier question") },
        ...Array.from({ length: 40 }, (_, index) => [
          { sessionUpdate: "agent_thought_chunk", content: text(`Old thought ${index}`) } as const,
          {
            sessionUpdate: "tool_call",
            toolCallId: `old-call-${index}`,
            title: `echo ${index}`,
            kind: "execute",
            status: "in_progress",
            rawInput: { CommandLine: `echo ${index}` },
          } as const,
          {
            sessionUpdate: "tool_call_update",
            toolCallId: `old-call-${index}`,
            status: "completed",
            rawOutput: { output: String(index), exit_code: 0 },
          } as const,
          { sessionUpdate: "agent_message_chunk", content: text(`Old answer ${index}`) } as const,
        ]).flat(),
        { sessionUpdate: "user_message_chunk", content: text("The request that was cut") },
      ];
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
        makeRuntime: (input) => {
          let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [acpMockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_SESSION_LIFECYCLE: "1" },
            },
          }).pipe(
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              loadSession: (sessionId, activationOptions) =>
                Effect.forEach(history, (update) => sessionUpdate!({ sessionId, update }), {
                  discard: true,
                }).pipe(Effect.andThen(runtime.loadSession(sessionId, activationOptions))),
            })),
          );
        },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-restart-history"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: nativeId,
      });
      const providerThread: OrchestrationV2ProviderThread = {
        ...(yield* session.ensureThread({ threadId, modelSelection, runtimePolicy })),
        nativeThreadRef: {
          driver: ProviderDriverKind.make("antigravity"),
          nativeId,
          strength: "strong",
        },
      };
      const turnInput = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        modelSelection,
        runtimePolicy,
        now: yield* DateTime.now,
      });
      const check = (request: string) =>
        session.hasRestartPrompt!({
          providerThread,
          turn: {} as never,
          text: request,
        });
      assert.isTrue(yield* check("The request that was cut"));
      assert.isFalse(yield* check("A request the agent never got"));
      assert.isFalse(yield* session.hasPendingBackgroundWork!);

      yield* session.startTurn(turnInput);
      const events = yield* session.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      assert.isTrue(items.some((item) => item.type === "assistant_message"));
      assert.notInclude(JSON.stringify(items), "old-call-");
      assert.notInclude(JSON.stringify(items), "Old ");
      assert.isEmpty(offers);
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each([false, true])(
    "resumes directly after inactivity and retries an empty model list (missing on first resume: %s)",
    (missingModels) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* Crypto.Crypto;
        const mockAgentPath = acpMockAgentPath;
        const activationCalls: Array<string> = [];
        const startedRequests: Array<{ readonly runtime: number; readonly method: string }> = [];
        const resumeInputs: Array<string | undefined> = [];
        const firstPromptWritten = yield* Deferred.make<void>();
        let runtimeOrdinal = 0;
        const instanceId = ProviderInstanceId.make("antigravity-resume-restart-test");
        const threadId = ThreadId.make("thread-antigravity-resume-restart");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) => {
            const ordinal = ++runtimeOrdinal;
            resumeInputs.push(input.resumeSessionId);
            let empty = ordinal === 2 && missingModels;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_SESSION_LIFECYCLE: "1",
                  ...(ordinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {}),
                },
              },
              requestLogger: (event) =>
                Effect.sync(() => {
                  if (event.status === "started") {
                    startedRequests.push({ runtime: ordinal, method: event.method });
                  }
                }).pipe(
                  Effect.andThen(
                    event.status === "started" && event.method === "session/prompt"
                      ? Deferred.succeed(firstPromptWritten, undefined)
                      : Effect.void,
                  ),
                  Effect.asVoid,
                ),
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime) => ({
                ...runtime,
                getConfigOptions: Effect.suspend(() =>
                  empty ? Effect.succeed([]) : runtime.getConfigOptions,
                ),
                loadSession: (sessionId, activationOptions) =>
                  Effect.sync(() => {
                    activationCalls.push(`load:${sessionId}`);
                  }).pipe(Effect.andThen(runtime.loadSession(sessionId, activationOptions))),
                resumeSession: (sessionId, activationOptions) =>
                  Effect.sync(() => {
                    empty = false;
                    activationCalls.push(`resume:${sessionId}`);
                  }).pipe(Effect.andThen(runtime.resumeSession(sessionId, activationOptions))),
              })),
            );
          },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-resume-restart"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        // 1. Switching to a different saved session on the live runtime must honor preferResumeSession.
        const otherThread: OrchestrationV2ProviderThread = {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "saved-session-2",
            strength: "strong",
          },
        };
        yield* session.resumeThread({
          providerThread: otherThread,
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(activationCalls, ["resume:saved-session-2"]);

        assert.isTrue(session.canReuseLoadedThread?.(otherThread));
        assert.isFalse(session.canReuseLoadedThread?.(providerThread));

        // 2. After inactivity retires the runtime, the next turn must restart directly into
        // session/resume without creating a throwaway session/new first.
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread: otherThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        );
        yield* Deferred.await(firstPromptWritten);
        yield* TestClock.adjust("15 minutes");
        const timedOut = yield* session.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.equal(
          timedOut[0]?.type === "turn.terminal" ? timedOut[0].status : undefined,
          "failed",
        );

        // The session manager must re-run resume here, where failure can trigger
        // a history handoff, before committing to the next native turn.
        assert.isFalse(session.canReuseLoadedThread?.(otherThread));
        const resume = (ordinal: number) =>
          session.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: otherThread,
              instanceId,
              modelSelection,
              runtimePolicy,
              now,
            }),
            runId: RunId.make(`run-antigravity-resume-${ordinal}`),
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: RunAttemptId.make(`attempt-antigravity-resume-${ordinal}`),
            rootNodeId: NodeId.make(`node-antigravity-resume-${ordinal}`),
          });
        if (missingModels) {
          const rejected = yield* Effect.flip(resume(2));
          assert.instanceOf(rejected, ProviderAdapter.ProviderAdapterTurnStartError);
          // The service uses ensureThread to detect when a handoff needs a fresh process.
          const current = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          assert.equal(current.nativeThreadRef?.nativeId, "saved-session-2");
          assert.isFalse(session.canReuseLoadedThread?.(otherThread));
        } else {
          yield* session.resumeThread({
            providerThread: otherThread,
            modelSelection,
            runtimePolicy,
          });
        }
        yield* resume(missingModels ? 3 : 2);
        assert.isTrue(session.canReuseLoadedThread?.(otherThread));
        assert.deepEqual(
          activationCalls,
          missingModels
            ? ["resume:saved-session-2", "resume:saved-session-2"]
            : ["resume:saved-session-2"],
        );
        const recovered = yield* session.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.equal(
          recovered[0]?.type === "turn.terminal" ? recovered[0].status : undefined,
          "completed",
        );

        assert.deepEqual(resumeInputs, [undefined, "saved-session-2"]);
        const secondRuntimeMethods = startedRequests
          .filter((entry) => entry.runtime === 2)
          .map((entry) => entry.method);
        assert.notInclude(secondRuntimeMethods, "session/new");
        assert.include(secondRuntimeMethods, "session/resume");
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 wake steer watchdog, skill dispatch, and async /compact", () => {
  it.effect("arms the inactivity watchdog when steering a promptless wake turn", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        undefined,
        { agentVersion: "1.5.14", holdsFirstPrompt: false },
      );
      const { session, providerThread, command, send, startTurn, until, throughTerminal } = opened;
      yield* startTurn(1, false);
      yield* throughTerminal;

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "done", exit_code: 0 },
      });
      const offer = yield* opened.awaitOffer;
      yield* offer.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Checking output..." },
      });
      const wakeEvents = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text.includes("Checking output"),
      );
      const providerTurnId = wakeEvents.findLast(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      if (
        providerTurnId?.type !== "turn_item.updated" ||
        providerTurnId.turnItem.providerTurnId === null
      ) {
        return assert.fail("expected wake turn id");
      }

      // Steer the promptless wake turn; the fixture holds the steer prompt open silently.
      const steering = yield* session
        .steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread,
          providerTurnId: providerTurnId.turnItem.providerTurnId,
          message: {
            messageId: MessageId.make("message-wake-steer-hang"),
            text: "Switch to the other branch",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.forkScoped);
      yield* opened.awaitSteerSent;
      yield* TestClock.adjust("15 minutes");
      // An unanswered steer counts as taken once its answer limit passes.
      yield* Fiber.join(steering);
      const terminalFiber = yield* throughTerminal.pipe(Effect.forkChild);
      yield* Effect.repeat(Effect.yieldNow, { times: 40 });
      const settled = terminalFiber.pollUnsafe();
      assert.isDefined(settled, "watchdog must fail a silent steer on a promptless wake turn");
      const events = yield* Fiber.join(terminalFiber);
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "failed");
      assert.include(
        terminal?.type === "turn.terminal" ? terminal.failure?.message : undefined,
        "15 minutes",
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("dispatches advertised skill mentions in prompt-steer messages", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.14",
        holdsFirstPrompt: true,
      });
      const { session, providerThread, command, send, startTurn, until, prompts, releaseSteer } =
        opened;
      yield* send({
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "deploy-check", description: "Check deploy" }],
        _meta: { availableSkills: ["deploy-check"] },
      });
      yield* startTurn(1, false);
      const started = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const providerTurnId = started.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-steer-skill"),
          text: "Please run $deploy-check on prod",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* releaseSteer;
      assert.deepEqual(prompts[1]?.prompt, [
        { type: "text", text: "/deploy-check Please run on prod" },
      ]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "waits briefly for asynchronous available_commands_update before rejecting /compact",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* Crypto.Crypto;
        const mockAgentPath = acpMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let allowCommands = false;
        const sentPrompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
        const instanceId = ProviderInstanceId.make("antigravity-async-compact-test");
        const threadId = ThreadId.make("thread-antigravity-async-compact");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_COMPACTION_PROMPT_ORDINALS: "1",
                },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(
                    Effect.andThen(
                      runtime.handleSessionUpdate((notification) =>
                        !allowCommands &&
                        notification.update.sessionUpdate === "available_commands_update"
                          ? Effect.void
                          : handler(notification),
                      ),
                    ),
                  ),
                prompt: (payload, promptOptions) => {
                  sentPrompts.push(payload.prompt);
                  return runtime.prompt(payload, promptOptions);
                },
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-async-compact"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
        });

        const compactFiber = yield* session.compactThread!(turnInput).pipe(Effect.forkChild);
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        assert.isUndefined(
          compactFiber.pollUnsafe(),
          "compactThread must wait briefly for the initial available_commands_update",
        );
        allowCommands = true;
        yield* sessionUpdate!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact", description: "Compact context" }],
          },
        });
        yield* Fiber.join(compactFiber);
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.deepEqual(sentPrompts, [[{ type: "text", text: "/compact" }]]);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 per-turn usage and read-repair across steer", () => {
  it.effect("captures agy per-turn PromptResponse.usage and normalizes uncached inputTokens", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const crypto = yield* Crypto.Crypto;
      const mockAgentPath = acpMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-usage-test");
      const threadId = ThreadId.make("thread-antigravity-usage");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (_payload, promptOptions) =>
                Effect.gen(function* () {
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  yield* sessionUpdate!({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Done." },
                    },
                  });
                  return {
                    stopReason: "end_turn" as const,
                    usage: {
                      inputTokens: 4280,
                      outputTokens: 38,
                      cachedReadTokens: 13705,
                      cachedWriteTokens: 0,
                      thoughtTokens: 0,
                      totalTokens: 18023,
                    },
                  };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-usage"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const completed = events.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.deepEqual(
        completed?.type === "provider_turn.updated" ? completed.providerTurn.turnTokenUsage : null,
        {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 17985,
          outputTokens: 38,
          cachedInputTokens: 13705,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
        },
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "preserves served client_view_file read-repair state across a mid-turn prompt steer",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* Crypto.Crypto;
        const mockAgentPath = acpMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-steer-reads-",
        });
        const served = path.join(workspace, "served.ts");
        yield* fileSystem.writeFileString(served, "export {};");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
        const readServed = yield* Deferred.make<void>();
        const steered = yield* Deferred.make<void>();
        let promptCount = 0;
        const instanceId = ProviderInstanceId.make("antigravity-steer-reads-test");
        const threadId = ThreadId.make("thread-antigravity-steer-reads");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.14" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                handleReadTextFile: (handler) =>
                  Effect.sync(() => {
                    readTextFile = handler;
                  }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    const ordinal = ++promptCount;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (ordinal === 1) {
                      yield* sessionUpdate!(
                        normalizeAntigravitySessionUpdate({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "tool_call",
                            toolCallId: "call_served_before_steer",
                            title: "Running client_view_file",
                            kind: "read",
                            status: "in_progress",
                            rawInput: { absolute_path: served },
                            locations: [{ path: served }],
                          },
                        }),
                      );
                      yield* readTextFile!(
                        { sessionId: "subagent-conversation", path: served },
                        { requestId: "read-served", method: "fs/read_text_file" },
                      );
                      yield* Deferred.succeed(readServed, undefined);
                      yield* Deferred.await(steered);
                      return { stopReason: "end_turn" as const };
                    }
                    yield* Deferred.succeed(steered, undefined);
                    yield* sessionUpdate!(
                      normalizeAntigravitySessionUpdate({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "tool_call_update",
                          toolCallId: "call_served_before_steer",
                          status: "failed",
                          rawOutput: "Model produced invalid output.",
                        },
                      }),
                    );
                    yield* sessionUpdate!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Continued after steer." },
                      },
                    });
                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-steer-reads"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now,
        });
        yield* session.startTurn(turnInput);
        yield* Deferred.await(readServed);
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        let providerTurnId: ProviderTurnId | undefined;
        while (providerTurnId === undefined) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "provider_turn.updated") {
            providerTurnId = event.providerTurn.id;
          }
        }
        yield* session.steerTurn({
          threadId,
          runId: turnInput.runId,
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-steer-keep-reads"),
            text: "Also check the tests",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal") break;
        }
        const readItem = seen.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_served_before_steer",
        );
        assert.equal(
          readItem?.type === "turn_item.updated" ? readItem.turnItem.status : undefined,
          "completed",
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "projects diffStr and structured changes[] for both small and >8KB ACP v1 file_change updates",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* Crypto.Crypto;
        const fileSystem = yield* FileSystem.FileSystem;
        const mockAgentPath = acpMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "antigravity-file-change-diffs-",
        });
        const instanceId = ProviderInstanceId.make("antigravity-file-change-diffs");
        const threadId = ThreadId.make("thread-antigravity-file-change-diffs");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let onSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const oldLines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}: ${"x".repeat(48)}`);
        const newLines = [...oldLines];
        newLines[4] = `line 5: EDITED ${"x".repeat(48)}`;
        const largeOld = `${oldLines.join("\n")}\n`;
        const largeNew = `${newLines.join("\n")}\n`;

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.16" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    onSessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      onSessionUpdate?.(
                        normalizeAntigravitySessionUpdate({
                          sessionId: "mock-session-1",
                          update,
                        }),
                      ) ?? Effect.void;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId: "edit_large",
                      title: "Editing /workspace/large.txt",
                      kind: "edit",
                      status: "in_progress",
                      rawInput: { Path: "/workspace/large.txt" },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "edit_large",
                      status: "completed",
                      content: [
                        {
                          type: "diff",
                          path: "/workspace/large.txt",
                          oldText: largeOld,
                          newText: largeNew,
                        },
                      ],
                    });
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId: "write_small",
                      title: "Creating /workspace/created.txt",
                      kind: "edit",
                      status: "in_progress",
                      rawInput: { Path: "/workspace/created.txt" },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "write_small",
                      status: "completed",
                      content: [
                        {
                          type: "diff",
                          path: "/workspace/created.txt",
                          newText: "hello world\n",
                        },
                      ],
                    });
                    return { stopReason: "end_turn" };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-diffs"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        );
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal") break;
        }
        const latestItem = (nativeId: string) => {
          const event = seen.findLast(
            (candidate) =>
              candidate.type === "turn_item.updated" &&
              candidate.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" ? event.turnItem : undefined;
        };
        const largeEdit = latestItem("edit_large");
        assert.equal(largeEdit?.type, "file_change");
        if (largeEdit?.type === "file_change") {
          assert.equal(largeEdit.fileName, "/workspace/large.txt");
          assert.deepEqual(largeEdit.changes, [
            { operation: "modify", path: "/workspace/large.txt" },
          ]);
          assert.include(largeEdit.diffStr ?? "", "+line 5: EDITED");
        }
        const smallWrite = latestItem("write_small");
        assert.equal(smallWrite?.type, "file_change");
        if (smallWrite?.type === "file_change") {
          assert.equal(smallWrite.fileName, "/workspace/created.txt");
          assert.deepEqual(smallWrite.changes, [
            { operation: "add", path: "/workspace/created.txt" },
          ]);
          assert.include(smallWrite.diffStr ?? "", "+hello world");
        }
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "hydrates T3 MCP tool output (delegate_task ids and MCP isError) when agy omits rawOutput",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* Crypto.Crypto;
        const fileSystem = yield* FileSystem.FileSystem;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mockAgentPath = acpMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "antigravity-mcp-output-",
        });
        const instanceId = ProviderInstanceId.make("antigravity-mcp-output");
        const threadId = ThreadId.make("thread-antigravity-mcp-output");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let onSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.16" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    onSessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      onSessionUpdate?.(
                        normalizeAntigravitySessionUpdate({
                          sessionId: "mock-session-1",
                          update,
                        }),
                      ) ?? Effect.void;
                    const delegateInput = {
                      task: "Inspect auth module",
                      title: "Auth review",
                      toolSummary: "Delegate auth review",
                    };
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId: "call_delegate",
                      title: "mcp_t3-code_delegate_task",
                      kind: "other",
                      status: "in_progress",
                      rawInput: delegateInput,
                      _meta: { is_mcp_tool_call: true },
                    });
                    // Server-side MCP handler executes and records the result before agy completes.
                    yield* mcpSessions.recordToolResult(threadId, "delegate_task", delegateInput, {
                      taskId: "task-abc",
                      childThreadId: "thread-child-1",
                      status: "running",
                    });
                    // agy 1.5.16 sends NO rawOutput and NO content on MCP completion.
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "call_delegate",
                      status: "completed",
                      _meta: { is_mcp_tool_call: true },
                    });
                    // A repeated completion update must retain the hydrated output.
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "call_delegate",
                      status: "completed",
                      _meta: { is_mcp_tool_call: true },
                    });

                    const failedInput = { threadId: "missing", toolSummary: "Read missing thread" };
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId: "call_read_err",
                      title: "mcp_t3-code_t3_thread_read",
                      kind: "other",
                      status: "in_progress",
                      rawInput: failedInput,
                      _meta: { is_mcp_tool_call: true },
                    });
                    yield* mcpSessions.recordToolResult(threadId, "t3_thread_read", failedInput, {
                      isError: true,
                      content: [{ type: "text", text: "Thread missing not found" }],
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "call_read_err",
                      status: "completed",
                      _meta: { is_mcp_tool_call: true },
                    });
                    return { stopReason: "end_turn" };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-mcp-out"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        );
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal") break;
        }
        const latestItem = (nativeId: string) => {
          const event = seen.findLast(
            (candidate) =>
              candidate.type === "turn_item.updated" &&
              candidate.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" ? event.turnItem : undefined;
        };
        const delegateItem = latestItem("call_delegate");
        assert.equal(delegateItem?.type, "dynamic_tool");
        if (delegateItem?.type === "dynamic_tool") {
          assert.equal(delegateItem.toolName, "t3-code.delegate_task");
          assert.deepEqual(delegateItem.output, {
            taskId: "task-abc",
            childThreadId: "thread-child-1",
            status: "running",
          });
        }
        const errItem = latestItem("call_read_err");
        assert.equal(errItem?.type, "dynamic_tool");
        if (errItem?.type === "dynamic_tool") {
          assert.equal(errItem.toolName, "t3-code.t3_thread_read");
          assert.deepEqual(errItem.output, {
            isError: true,
            content: [{ type: "text", text: "Thread missing not found" }],
          });
        }
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each([
    {
      scenario: "the Neon turn with hidden reasoning",
      thoughtTokens: 258,
      outputTokens: 349,
      showSummary: false,
      useTools: true,
      expectedRate: "~16 tok/s",
    },
    {
      scenario: "hidden reasoning without tools",
      thoughtTokens: 258,
      outputTokens: 349,
      showSummary: false,
      useTools: false,
      expectedRate: "~16 tok/s",
    },
    {
      scenario: "a reasoning summary with a zero reasoning count",
      thoughtTokens: 0,
      outputTokens: 400,
      showSummary: true,
      useTools: false,
      expectedRate: "~18 tok/s",
    },
    {
      scenario: "tool calls with no reasoning count",
      thoughtTokens: 0,
      outputTokens: 40,
      showSummary: false,
      useTools: true,
      expectedRate: "~2 tok/s",
    },
    {
      scenario: "streamed text only",
      thoughtTokens: 0,
      outputTokens: 40,
      showSummary: false,
      useTools: false,
      expectedRate: "55 tok/s",
    },
  ])(
    "records Antigravity usage and generation for $scenario",
    ({ thoughtTokens, outputTokens, showSummary, useTools, expectedRate }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* Crypto.Crypto;
        const fileSystem = yield* FileSystem.FileSystem;
        const mockAgentPath = acpMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "antigravity-usage-polish-",
        });
        const instanceId = ProviderInstanceId.make("antigravity-usage-polish");
        const threadId = ThreadId.make("thread-antigravity-usage-polish");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let onSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.16" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    onSessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      onSessionUpdate?.(
                        normalizeAntigravitySessionUpdate({
                          sessionId: "mock-session-1",
                          update,
                        }),
                      ) ?? Effect.void;
                    // The ACP thought stream can carry a summary of billed reasoning.
                    yield* TestClock.adjust(200);
                    if (showSummary) {
                      yield* send({
                        sessionUpdate: "agent_thought_chunk",
                        content: { type: "text", text: "Planning command..." },
                      });
                    }
                    yield* TestClock.adjust(1_000);
                    if (useTools) {
                      yield* send({
                        sessionUpdate: "tool_call",
                        toolCallId: "cmd_with_summary",
                        title: "git status",
                        kind: "execute",
                        status: "in_progress",
                        rawInput: {
                          CommandLine: "git status",
                          toolSummary: "Check repository status",
                        },
                      });
                      yield* TestClock.adjust(19_893);
                      yield* send({
                        sessionUpdate: "tool_call_update",
                        toolCallId: "cmd_with_summary",
                        status: "completed",
                        rawOutput: { output: "clean\n", exit_code: 0 },
                      });
                      yield* send({
                        sessionUpdate: "tool_call",
                        toolCallId: "cmd_plain",
                        title: "ls -la",
                        kind: "execute",
                        status: "completed",
                        rawInput: { CommandLine: "ls -la" },
                      });
                      yield* send({
                        sessionUpdate: "tool_call",
                        toolCallId: "img_gen_1",
                        title: "generate_image",
                        kind: "other",
                        status: "completed",
                        rawOutput: {
                          imageName: "diagram",
                          imagePath: "file:///workspace/diagram.png",
                        },
                      });
                      yield* send({
                        sessionUpdate: "tool_call",
                        toolCallId: "manage_list",
                        title: "Run manage_task",
                        kind: "other",
                        status: "completed",
                        rawInput: { Action: "list" },
                      });
                    } else {
                      yield* TestClock.adjust(19_893);
                    }
                    yield* send({
                      sessionUpdate: "usage_update",
                      used: 14_200,
                      size: 1_048_576,
                    });
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "All set." },
                    });
                    yield* TestClock.adjust(725);
                    yield* send({
                      sessionUpdate: "usage_update",
                      used: 15_000,
                      size: 1_048_576,
                    });
                    return {
                      stopReason: "end_turn",
                      usage: {
                        inputTokens: 3_000,
                        cachedReadTokens: 12_000,
                        cachedWriteTokens: 0,
                        outputTokens,
                        thoughtTokens,
                        totalTokens: 15_000 + outputTokens,
                      },
                    };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-usage-polish"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        );
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal") break;
        }
        const turnUpdates = seen.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn] : [],
        );
        // Mid-turn live tokenUsage update from usage_update
        const runningWithUsage = turnUpdates.find(
          (turn) => turn.status === "running" && turn.tokenUsage?.usedTokens === 14_200,
        );
        assert.isDefined(runningWithUsage);
        assert.equal(runningWithUsage?.tokenUsage?.maxTokens, 1_048_576);

        const finalTurn = turnUpdates.at(-1);
        assert.equal(finalTurn?.status, "completed");
        assert.deepInclude(finalTurn?.tokenUsage, {
          usedTokens: 15_000,
          maxTokens: 1_048_576,
          inputTokens: 15_000,
          cachedInputTokens: 12_000,
          outputTokens,
          reasoningOutputTokens: thoughtTokens,
        });
        assert.deepInclude(finalTurn?.turnTokenUsage, {
          outputTokens,
          reasoningTokens: thoughtTokens,
        });
        const endToEnd = expectedRate.startsWith("~");
        assert.deepInclude(finalTurn?.generation, {
          basis: endToEnd ? "end-to-end" : "decode",
          outputTokens,
          generatingMs: endToEnd ? 21_818 : 725,
          replies: 1,
        });
        assert.equal(formatGenerationRate(finalTurn?.generation), expectedRate);
        if (endToEnd) assert.isUndefined(finalTurn?.generation?.lastReply?.firstTokenMs);
        if (!useTools) return;

        const latestItem = (nativeId: string) => {
          const event = seen.findLast(
            (candidate) =>
              candidate.type === "turn_item.updated" &&
              candidate.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" ? event.turnItem : undefined;
        };
        const cmdWithSummary = latestItem("cmd_with_summary");
        assert.equal(cmdWithSummary?.type, "command_execution");
        assert.equal(cmdWithSummary?.title, "Check repository status");

        const cmdPlain = latestItem("cmd_plain");
        assert.equal(cmdPlain?.type, "command_execution");
        assert.isNull(cmdPlain?.title);

        const imgGen = latestItem("img_gen_1");
        assert.equal(imgGen?.type, "dynamic_tool");
        if (imgGen?.type === "dynamic_tool") {
          assert.equal(imgGen.viewedImagePath, "/workspace/diagram.png");
        }

        const manageList = latestItem("manage_list");
        assert.equal(manageList?.type, "dynamic_tool");
        assert.equal(manageList?.title, "List background tasks");
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 agy >= 1.5.15 open-prompt background waiting", () => {
  it.effect.each(["failed command", "model reacted", "command and timer", "long output"] as const)(
    "delivers unseen held-prompt results once: %s",
    (scenario) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 1, toolSummary: "Run benchmark" },
          undefined,
          { agentVersion: "1.5.16", holdsFirstPrompt: true },
        );
        yield* opened.startTurn(1, false);
        yield* opened.awaitFirstPrompt;
        if (scenario === "command and timer") {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: "timer",
            kind: "other",
            title: "Run schedule",
            status: "in_progress",
            rawInput: { DurationSeconds: 10, Prompt: "Check progress" },
          });
        }
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_fetch",
          status: "failed",
          rawOutput: {
            combinedOutput:
              scenario === "long output"
                ? [
                    "old line",
                    ...Array<string>(20).fill("界".repeat(100)),
                    "benchmark stopped",
                  ].join("\n")
                : "benchmark stopped",
            exitCode: -9,
          },
        });
        if (scenario === "command and timer") {
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "timer",
            status: "completed",
          });
        }
        if (scenario === "model reacted") {
          yield* opened.send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "It failed." },
          });
        }
        yield* opened.finishFirstPrompt;
        yield* opened.throughTerminal;
        const wakeText = opened.offers[0]?.detail ?? undefined;
        yield* opened.startTurn(2, false, wakeText);
        // Re-reporting the same native tool in a later turn cannot re-arm its wake.
        yield* opened.send({
          sessionUpdate: "tool_call",
          ...opened.command,
          status: "in_progress",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "failed",
        });
        yield* opened.releaseSteer;
        yield* opened.throughTerminal;
        if (scenario === "model reacted") {
          assert.lengthOf(opened.offers, 0);
        } else {
          assert.lengthOf(opened.offers, 1);
          assert.equal(opened.offers[0]?.delivery, "message_text");
          assert.include(JSON.stringify(opened.prompts[1]?.prompt), JSON.stringify(wakeText));
          const detail = opened.offers[0]?.detail ?? "";
          assert.match(detail, /^Background command failed \(exit -9\): Run benchmark\n/);
          assert.include(detail, "benchmark stopped");
          if (scenario === "long output") {
            assert.isAtMost(Buffer.byteLength(detail), 2048);
            assert.notInclude(detail, "old line");
            assert.notInclude(detail, "\uFFFD");
          }
          if (scenario === "command and timer")
            assert.include(detail, "Background timer completed:");
        }
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("shows the command and timer cancelled by Stop as interrupted", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 1 }, undefined, {
        agentVersion: "1.5.16",
        holdsFirstPrompt: true,
        // agy closes its command as failed and its timer as completed before acknowledging cancel.
        cancelUpdates: [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_fetch",
            status: "failed",
            rawOutput: { combinedOutput: "Partial output" },
          },
          { sessionUpdate: "tool_call_update", toolCallId: "timer", status: "completed" },
        ],
      });
      yield* opened.startTurn(1, false);
      const started = yield* opened.throughPromptSettled;
      const turn = started.find((event) => event.type === "provider_turn.updated");
      if (turn === undefined) return assert.fail("expected a running turn");
      yield* opened.send({
        sessionUpdate: "tool_call",
        toolCallId: "timer",
        kind: "other",
        title: "Run schedule",
        rawInput: { DurationSeconds: 100, Prompt: "Check progress" },
        status: "in_progress",
      });
      yield* opened.session.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: turn.providerTurn.id,
        requestRuntimeRestart: true,
      });
      assert.isFalse(
        opened.session.canReuseLoadedThread?.(opened.providerThread),
        "Stop on an unsettled prompt must recycle the process",
      );
      const events = yield* opened.throughTerminal;
      const finalTools = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      assert.deepInclude(
        finalTools.findLast((item) => item.type === "command_execution"),
        {
          status: "interrupted",
          output: "Partial output",
        },
      );
      assert.equal(
        finalTools.findLast((item) => item.type === "dynamic_tool")?.status,
        "interrupted",
      );
      assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "interrupted" });
      assert.lengthOf(opened.offers, 0);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each([
    { input: { DurationSeconds: "1800" }, description: "Set timer", wakes: true },
    {
      input: { CronExpression: "*/30 * * * *" },
      description: "Schedule recurring job",
      wakes: false,
    },
  ])("shows a chat that only waits for its schedule as waiting: $description", (schedule) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-25T05:30:52.935Z"));
      const { command, startTurn, until } = yield* openSessionWithRunningCommand(
        { ...schedule.input, Prompt: "Check progress" },
        { kind: "other", title: "Run schedule" },
        { agentVersion: "1.5.16", holdsFirstPrompt: true },
      );
      yield* startTurn(1, false);
      const waiting = (yield* until(
        (event) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.waitingOnBackgroundWork === true,
      )).at(-1);
      assert.deepEqual(
        waiting?.type === "provider_thread.updated" &&
          waiting.providerThread.pendingBackgroundTasks,
        [
          {
            taskId: command.toolCallId,
            kind: "background_task",
            description: schedule.description,
            ...(schedule.wakes ? { wakeAt: "2026-11-25T06:00:52.935Z" } : {}),
          },
        ],
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("keeps the timer wait through native tool updates and a steer", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-25T05:30:52.935Z"));
      const opened = yield* openSessionWithRunningCommand(
        { DurationSeconds: 1800, Prompt: "Check progress" },
        { kind: "other", title: "Run schedule" },
        { agentVersion: "1.5.16", holdsFirstPrompt: true },
      );
      const { session, providerThread, command: timer, usage, send, startTurn, until } = opened;
      const command = {
        toolCallId: "call_rollouts",
        title: "Run command",
        kind: "execute",
        rawInput: {
          CommandLine: "run-rollouts",
          WaitMsBeforeAsync: 500,
          IsDaemon: false,
          toolSummary: "Run teacher rollouts on Modal",
        },
      } as const;
      const waitRoster = (count: number) =>
        until(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.waitingOnBackgroundWork === true &&
            event.providerThread.pendingBackgroundTasks?.length === count,
        );
      yield* startTurn(1, false);
      const started = yield* waitRoster(1);
      const waiting = started.at(-1);
      const waitStart = (event: typeof waiting) =>
        event?.type === "provider_thread.updated"
          ? event.providerThread.backgroundWaitStartedAt
          : undefined;
      assert.equal(waitStart(waiting), "2026-11-25T05:30:52.935Z");
      assert.deepEqual(
        waiting?.type === "provider_thread.updated" &&
          waiting.providerThread.pendingBackgroundTasks,
        [
          {
            taskId: timer.toolCallId,
            kind: "background_task",
            description: "Set timer",
            wakeAt: "2026-11-25T06:00:52.935Z",
          },
        ],
      );
      yield* TestClock.adjust("2 seconds");
      yield* send({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
      assert.equal(waitStart((yield* waitRoster(2)).at(-1)), waitStart(waiting));
      yield* send(usage);
      const providerTurnId = started.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("steer-while-timer-waits"),
          text: "Check the rollouts too",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0);
      const resumed = yield* until(
        (event) =>
          event.type === "provider_thread.updated" && !event.providerThread.waitingOnBackgroundWork,
      );
      assert.isUndefined(waitStart(resumed.at(-1)));
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I will check the rollouts." },
      });
      // Native command updates after assistant text must not overwrite the reply's end signal.
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: command.toolCallId,
        status: "in_progress",
      });
      yield* TestClock.adjust("3 seconds");
      yield* send(usage);
      assert.equal(waitStart((yield* waitRoster(2)).at(-1)), "2026-11-25T05:30:57.935Z");
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: command.toolCallId,
        status: "failed",
      });
      const afterFailure = yield* waitRoster(1);
      const timerOnly = afterFailure.at(-1);
      assert.deepEqual(
        timerOnly?.type === "provider_thread.updated" &&
          timerOnly.providerThread.pendingBackgroundTasks?.map((task) => task.taskId),
        [timer.toolCallId],
      );
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: timer.toolCallId,
        status: "completed",
      });
      yield* opened.releaseSteer;
      const terminal = yield* opened.throughTerminal;
      const cleared = terminal.findLast((event) => event.type === "provider_thread.updated");
      assert.deepEqual(cleared?.providerThread.pendingBackgroundTasks, []);
      assert.isUndefined(cleared?.providerThread.backgroundWaitStartedAt);
      assert.equal(terminal.at(-1)?.type, "turn.terminal");
      assert.equal(opened.cancels(), 0);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "projects named swarm workers, waits on an open ACP prompt, and idles the workers on end_turn",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* Crypto.Crypto;
        const fileSystem = yield* FileSystem.FileSystem;
        const mockAgentPath = acpMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "antigravity-1516-waiting-",
        });
        const instanceId = ProviderInstanceId.make("antigravity-1516-waiting");
        const threadId = ThreadId.make("thread-antigravity-1516-waiting");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let onSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const waitingGate = yield* Deferred.make<void>();
        const wakeGate = yield* Deferred.make<void>();
        const finishPromptGate = yield* Deferred.make<void>();

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.17" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    onSessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      onSessionUpdate?.(
                        normalizeAntigravitySessionUpdate({
                          sessionId: "mock-session-1",
                          update,
                        }),
                      ) ?? Effect.void;
                    // Launch a non-daemon command and two named workers.
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId: "bg_bench",
                      title: "bench --full",
                      kind: "execute",
                      status: "in_progress",
                      rawInput: {
                        CommandLine: "bench --full",
                        IsDaemon: false,
                        WaitMsBeforeAsync: 500,
                        toolSummary: "Run full benchmark",
                      },
                    });
                    for (const name of ["colors", "fruits"]) {
                      yield* send({
                        sessionUpdate: "tool_call",
                        toolCallId: name,
                        title: "Running swarm",
                        kind: "other",
                        status: "in_progress",
                        rawInput: {
                          action: "add",
                          name,
                          brief: `Count distinct lines in ${name}.txt`,
                          ...(name === "colors" ? { model: "gemini-3.8-flash" } : {}),
                        },
                      });
                      yield* send({
                        sessionUpdate: "tool_call_update",
                        toolCallId: name,
                        status: "completed",
                      });
                    }
                    // Initial reply closes with usage_update while the ACP prompt stays open.
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Running benchmark and researcher." },
                    });
                    yield* send({
                      sessionUpdate: "usage_update",
                      used: 14_000,
                      size: 1_048_576,
                    });
                    yield* Deferred.await(waitingGate);

                    // Background command completes and agent wakes inside the SAME prompt.
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "bg_bench",
                      status: "completed",
                      rawOutput: { output: "score: 99\n", exit_code: 0 },
                    });
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Both finished cleanly." },
                    });
                    yield* Deferred.await(wakeGate);
                    yield* send({
                      sessionUpdate: "usage_update",
                      used: 16_000,
                      size: 1_048_576,
                    });
                    yield* Deferred.await(finishPromptGate);
                    return {
                      stopReason: "end_turn",
                      usage: {
                        inputTokens: 4_000,
                        cachedReadTokens: 12_000,
                        cachedWriteTokens: 0,
                        outputTokens: 320,
                        thoughtTokens: 100,
                        totalTokens: 16_320,
                      },
                    };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-1516-waiting"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        );

        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const waitFor = <A>(
          match: (event: ProviderAdapter.ProviderAdapterV2Event) => A | undefined,
        ) =>
          Effect.gen(function* () {
            while (true) {
              const event = yield* Queue.take(events);
              seen.push(event);
              const matched = match(event);
              if (matched !== undefined) return matched;
            }
          });

        // Wait for all tasks so an update from midway through the launch cannot satisfy this check.
        const waitingThread = yield* waitFor((event) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.waitingOnBackgroundWork === true &&
          event.providerThread.pendingBackgroundTasks?.length === 3
            ? event.providerThread
            : undefined,
        );
        assert.deepEqual(
          waitingThread.pendingBackgroundTasks?.map((task) => ({
            taskId: task.taskId,
            kind: task.kind,
            description: task.description,
            wakesAgent: task.kind === "command" ? task.wakesAgent : undefined,
          })),
          [
            {
              taskId: "colors",
              kind: "subagent",
              description: "colors",
              wakesAgent: undefined,
            },
            {
              taskId: "fruits",
              kind: "subagent",
              description: "fruits",
              wakesAgent: undefined,
            },
            {
              taskId: "bg_bench",
              kind: "command",
              description: "Run full benchmark",
              wakesAgent: true,
            },
          ],
        );

        // 2. When the background command completes and the agent wakes up, waiting clears back to Working.
        yield* Deferred.succeed(waitingGate, undefined);
        const resumedThread = yield* waitFor((event) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.waitingOnBackgroundWork === undefined &&
          (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0
            ? event.providerThread
            : undefined,
        );
        assert.isUndefined(resumedThread.waitingOnBackgroundWork);

        // The prompt response closes the run; the worker launch ACK alone cannot close it.
        yield* Deferred.succeed(wakeGate, undefined);
        yield* Deferred.succeed(finishPromptGate, undefined);
        const terminal = yield* waitFor((event) =>
          event.type === "turn.terminal" ? event : undefined,
        );
        assert.equal(terminal.status, "completed");
        assert.notProperty(terminal, "continuationExpected");
        for (const name of ["colors", "fruits"]) {
          const updates = seen.flatMap((event) =>
            event.type === "subagent.updated" && event.subagent.title === name
              ? [event.subagent]
              : [],
          );
          assert.deepEqual(
            updates.map((task) => task.status),
            ["pending", "running", "idle"],
          );
          const workerModel = name === "colors" ? "gemini-3.8-flash" : modelSelection.model;
          assert.isTrue(updates.every((task) => task.model === workerModel));
        }
        assert.isFalse(
          seen.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.title === "Running swarm",
          ),
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "does not set waitingOnBackgroundWork for a daemon command on 1.5.16 and keeps pre-1.5.15 deferred finalize intact on 1.5.14",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* Crypto.Crypto;
        const fileSystem = yield* FileSystem.FileSystem;
        const mockAgentPath = acpMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "antigravity-1516-daemon-",
        });
        const instanceId = ProviderInstanceId.make("antigravity-1516-daemon");
        const threadId = ThreadId.make("thread-antigravity-1516-daemon");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let onSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.16" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    onSessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      onSessionUpdate?.(
                        normalizeAntigravitySessionUpdate({
                          sessionId: "mock-session-1",
                          update,
                        }),
                      ) ?? Effect.void;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId: "daemon_dev",
                      title: "npm run dev",
                      kind: "execute",
                      status: "in_progress",
                      rawInput: {
                        CommandLine: "npm run dev",
                        IsDaemon: true,
                        WaitMsBeforeAsync: 500,
                      },
                    });
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Dev server started." },
                    });
                    yield* send({
                      sessionUpdate: "usage_update",
                      used: 12_000,
                      size: 1_048_576,
                    });
                    return { stopReason: "end_turn" };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-1516-daemon"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        );
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal") break;
        }
        assert.isFalse(
          seen.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.waitingOnBackgroundWork === true,
          ),
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 inline media reload, steering, interrupt, and wake retirement", () => {
  const mediaLimitWarning =
    "\n⚠ agent executor error: generating and executing: resolving message[205] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824\n";
  const mediaLimitDetail =
    "agent executor error: generating and executing: resolving message[205] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824";

  it.effect(
    "preserves inline media headroom across interrupt/restart, process reload, repeated huge images, refused steer -> queued send, and resets on rollback",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* ProviderHost.ProviderHost;
        const resolve = (attachment: ChatAttachment) =>
          resolveAttachmentPath({ attachmentsDir: host.paths.attachmentsDir, attachment });
        const hugeImage: ChatAttachment = {
          type: "image",
          id: "huge-jpeg",
          name: "huge.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 9 * 1024 * 1024,
        };
        const fitImage: ChatAttachment = {
          type: "image",
          id: "fit-jpeg",
          name: "fit.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 3 * 1024 * 1024,
        };
        const hugePath = resolve(hugeImage)!;
        const fitPath = resolve(fitImage)!;
        yield* fs.writeFile(hugePath, new Uint8Array(0));
        yield* fs.truncate(hugePath, 9 * 1024 * 1024);
        yield* fs.writeFile(fitPath, new Uint8Array(0));
        yield* fs.truncate(fitPath, 3 * 1024 * 1024);

        const instanceId = ProviderInstanceId.make("antigravity-media-rejoin");
        const threadId = ThreadId.make("thread-antigravity-media-rejoin");
        const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: host.paths.baseDir,
        });

        const openFake = (
          initialSessionId: string,
          saved?: OrchestrationV2ProviderThreadNativeMetadata,
          rollbackSessionId?: string,
        ) =>
          Effect.gen(function* () {
            const requests = yield* Queue.unbounded<{
              readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
              readonly isSteer: boolean;
              readonly reply: Deferred.Deferred<
                { readonly mode: "ok" } | { readonly mode: "cancel" } | { readonly mode: "refuse" }
              >;
            }>();
            const resumedIds: Array<string | undefined> = [];
            let spawnCount = 0;
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              selfInvocation: yield* resolveSelfInvocation(),
              withProcess: (_stop, task) => task,
              defaultModel: Effect.undefined,
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  spawnCount += 1;
                  resumedIds.push(runtimeInput.resumeSessionId);
                  const sessionId =
                    runtimeInput.resumeSessionId ??
                    (spawnCount > 1 && rollbackSessionId !== undefined
                      ? rollbackSessionId
                      : initialSessionId);
                  let update: Parameters<
                    AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
                  >[0] = () => Effect.void;
                  let currentReply:
                    | Deferred.Deferred<
                        | { readonly mode: "ok" }
                        | { readonly mode: "cancel" }
                        | { readonly mode: "refuse" }
                      >
                    | undefined;
                  const mockLayer = Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
                    processContainment: "none",
                    start: () =>
                      Effect.succeed({
                        sessionId,
                        modelConfigId: undefined,
                        sessionSetupResult: { sessionId },
                        initializeResult: {
                          protocolVersion: 1,
                          agentInfo: { name: "agy", version: "1.5.31" },
                          agentCapabilities: {
                            sessionCapabilities: { resume: {} },
                            promptCapabilities: { image: true, audio: true, embeddedContext: true },
                          },
                        },
                      }),
                    setMode: () => Effect.succeed({}),
                    getModeState: Effect.undefined,
                    getConfigOptions: Effect.succeed([]),
                    getEvents: () => Stream.empty,
                    drainEvents: Effect.void,
                    handleReadTextFile: () => Effect.void,
                    handleRequestPermission: () => Effect.void,
                    handleElicitation: () => Effect.void,
                    handleSessionUpdate: (handler) =>
                      Effect.sync(() => {
                        update = handler;
                      }),
                    cancel: Effect.suspend(() =>
                      currentReply === undefined
                        ? Effect.void
                        : Deferred.succeed(currentReply, { mode: "cancel" } as const).pipe(
                            Effect.asVoid,
                          ),
                    ),
                    prompt: ({ prompt }, options) =>
                      Effect.gen(function* () {
                        const reply = yield* Deferred.make<
                          | { readonly mode: "ok" }
                          | { readonly mode: "cancel" }
                          | { readonly mode: "refuse" }
                        >();
                        currentReply = reply;
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        yield* Queue.offer(requests, {
                          prompt,
                          isSteer: options?.isSteer === true,
                          reply,
                        });
                        const decision = yield* Deferred.await(reply);
                        if (decision.mode === "refuse") {
                          return yield* new EffectAcpErrors.AcpRequestError({
                            code: -32603,
                            errorMessage: "Agent busy; cannot steer right now",
                          });
                        }
                        if (decision.mode === "cancel") {
                          return { stopReason: "cancelled" as const };
                        }
                        yield* update({
                          sessionId,
                          update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "Done." },
                          },
                        });
                        return { stopReason: "end_turn" as const };
                      }),
                  });
                  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                    Effect.provide(mockLayer),
                  );
                }),
            }).pipe(
              Effect.provideService(ProviderHost.ProviderHost, {
                ...host,
                resolveAttachmentPath: resolve,
              }),
            );
            const input = { threadId, modelSelection, runtimePolicy };
            const session = yield* adapter.openSession({
              ...input,
              providerSessionId: ProviderSessionId.make(`media-rejoin-${initialSessionId}`),
              ...(saved === undefined ? {} : { initialNativeThreadId: initialSessionId }),
            });
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            yield* session.events.pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkScoped,
            );
            const initial = yield* session.ensureThread(input);
            const providerThread =
              saved === undefined
                ? initial
                : yield* session.resumeThread({
                    providerThread: { ...initial, nativeMetadata: saved },
                  });
            const takeThrough = (
              predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean,
            ) =>
              Effect.gen(function* () {
                const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
                while (true) {
                  const event = yield* Queue.take(events);
                  seen.push(event);
                  if (predicate(event)) return seen;
                }
              });
            return { session, providerThread, requests, resumedIds, takeThrough };
          });

        // 1. Fresh session sends a 9 MiB image (12 MiB base64), then user clicks Stop (interrupt + restart).
        const first = yield* openFake("media-rejoin-1");
        assert.deepEqual(first.providerThread.nativeMetadata?.acpInlineMedia, {
          sessionId: "media-rejoin-1",
          bytes: 0,
        });
        const turn1 = makeTurnInput({
          threadId,
          providerThread: first.providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          ordinal: 1,
          now: yield* DateTime.now,
        });
        yield* first.session.startTurn({
          ...turn1,
          nativeThreadHasTurns: false,
          message: { ...turn1.message, attachments: [hugeImage] },
        });
        const req1 = yield* Queue.take(first.requests);
        assert.isTrue(req1.prompt.some((block) => block.type === "image"));
        const started1 = yield* first.takeThrough(
          (event) => event.type === "provider_turn.updated",
        );
        const turn1Id = started1.find((event) => event.type === "provider_turn.updated")!
          .providerTurn.id;
        yield* first.session.interruptTurn({
          providerThread: first.providerThread,
          providerTurnId: turn1Id,
          requestRuntimeRestart: true,
        });
        const interrupted1 = yield* first.takeThrough((event) => event.type === "turn.terminal");
        assert.equal(interrupted1.at(-1)?.type, "turn.terminal");
        const savedAfterInterrupt = interrupted1.findLast(
          (event) => event.type === "provider_thread.updated",
        )?.providerThread.nativeMetadata;
        assert.deepEqual(savedAfterInterrupt?.acpInlineMedia, {
          sessionId: "media-rejoin-1",
          bytes: 12 * 1024 * 1024,
        });

        // Verify in-process restart after Stop resumes "media-rejoin-1" and still enforces remaining 4 MiB.
        const turn1b = makeTurnInput({
          threadId,
          providerThread: {
            ...first.providerThread,
            nativeMetadata: savedAfterInterrupt ?? null,
          },
          instanceId,
          modelSelection,
          runtimePolicy,
          ordinal: 2,
          now: yield* DateTime.now,
        });
        yield* first.session.startTurn({
          ...turn1b,
          nativeThreadHasTurns: true,
          message: { ...turn1b.message, attachments: [hugeImage] },
        });
        const req1b = yield* Queue.take(first.requests);
        assert.deepEqual(first.resumedIds, [undefined, "media-rejoin-1"]);
        assert.isFalse(req1b.prompt.some((block) => block.type === "image"));
        assert.isTrue(
          req1b.prompt.some(
            (block) => block.type === "text" && block.text.includes(`Use read_file on ${hugePath}`),
          ),
        );
        yield* Deferred.succeed(req1b.reply, { mode: "ok" } as const);
        const finished1b = yield* first.takeThrough((event) => event.type === "turn.terminal");
        const savedAfterRestart = finished1b.findLast(
          (event) => event.type === "provider_thread.updated",
        )?.providerThread.nativeMetadata;
        assert.deepEqual(savedAfterRestart?.acpInlineMedia, {
          sessionId: "media-rejoin-1",
          bytes: 12 * 1024 * 1024,
        });

        // 2. Reload into a fresh adapter process: repeated huge image on turn + steer stays path-only,
        // while a refused steer with a fitting 3 MiB image is conservatively charged before queued resend.
        const reloaded = yield* openFake(
          "media-rejoin-1",
          savedAfterRestart ?? undefined,
          "media-rejoin-2",
        );
        const turn2 = makeTurnInput({
          threadId,
          providerThread: reloaded.providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          ordinal: 3,
          now: yield* DateTime.now,
        });
        yield* reloaded.session.startTurn({
          ...turn2,
          nativeThreadHasTurns: true,
          message: { ...turn2.message, attachments: [hugeImage] },
        });
        const req2 = yield* Queue.take(reloaded.requests);
        assert.isFalse(req2.prompt.some((block) => block.type === "image"));
        assert.isTrue(
          req2.prompt.some(
            (block) => block.type === "text" && block.text.includes(`Use read_file on ${hugePath}`),
          ),
        );
        const started2 = yield* reloaded.takeThrough(
          (event) => event.type === "provider_turn.updated",
        );
        const turn2Id = started2.find((event) => event.type === "provider_turn.updated")!
          .providerTurn.id;

        // Steer with repeated huge image: must stay path-only.
        const hugeSteerFiber = yield* reloaded.session
          .steerTurn({
            threadId,
            runId: turn2.runId,
            providerThread: reloaded.providerThread,
            providerTurnId: turn2Id,
            message: {
              ...turn2.message,
              messageId: MessageId.make("steer-huge"),
              attachments: [hugeImage],
            },
          })
          .pipe(Effect.forkScoped);
        const steerHugeReq = yield* Queue.take(reloaded.requests);
        assert.isTrue(steerHugeReq.isSteer);
        assert.isFalse(steerHugeReq.prompt.some((block) => block.type === "image"));
        assert.isTrue(
          steerHugeReq.prompt.some(
            (block) => block.type === "text" && block.text.includes(`Use read_file on ${hugePath}`),
          ),
        );
        yield* Deferred.succeed(req2.reply, { mode: "ok" } as const);
        yield* Fiber.join(hugeSteerFiber);

        // Steer with fitting 3 MiB image (4 MiB base64) that agy refuses -> queued send must not exceed 16 MiB.
        const refusedSteerFiber = yield* reloaded.session
          .steerTurn({
            threadId,
            runId: turn2.runId,
            providerThread: reloaded.providerThread,
            providerTurnId: turn2Id,
            message: {
              ...turn2.message,
              messageId: MessageId.make("steer-fit-refused"),
              attachments: [fitImage],
            },
          })
          .pipe(Effect.flip, Effect.forkScoped);
        const steerFitReq = yield* Queue.take(reloaded.requests);
        assert.isTrue(steerFitReq.prompt.some((block) => block.type === "image"));
        yield* Deferred.succeed(steerFitReq.reply, { mode: "refuse" } as const);
        const steerError = yield* Fiber.join(refusedSteerFiber);
        assert.instanceOf(steerError, ProviderAdapter.ProviderAdapterSteerRunUnsupportedError);
        assert.isTrue(steerError.refused === true);

        yield* Deferred.succeed(steerHugeReq.reply, { mode: "ok" } as const);
        const finished2 = yield* reloaded.takeThrough((event) => event.type === "turn.terminal");
        const savedAfterSteer = finished2.findLast(
          (event) => event.type === "provider_thread.updated",
        )?.providerThread.nativeMetadata;
        assert.deepEqual(savedAfterSteer?.acpInlineMedia, {
          sessionId: "media-rejoin-1",
          bytes: 16 * 1024 * 1024,
        });

        // Queued resend after refusal sees 0 remaining bytes and sends local path instead of overflowing.
        const turn3 = makeTurnInput({
          threadId,
          providerThread: { ...reloaded.providerThread, nativeMetadata: savedAfterSteer ?? null },
          instanceId,
          modelSelection,
          runtimePolicy,
          ordinal: 4,
          now: yield* DateTime.now,
        });
        yield* reloaded.session.startTurn({
          ...turn3,
          nativeThreadHasTurns: true,
          message: { ...turn3.message, attachments: [fitImage] },
        });
        const req3 = yield* Queue.take(reloaded.requests);
        assert.isFalse(req3.prompt.some((block) => block.type === "image"));
        assert.isTrue(
          req3.prompt.some(
            (block) => block.type === "text" && block.text.includes(`Use read_file on ${fitPath}`),
          ),
        );
        yield* Deferred.succeed(req3.reply, { mode: "ok" } as const);
        yield* reloaded.takeThrough((event) => event.type === "turn.terminal");

        // 3. Rollback starts a fresh replacement session whose media budget resets to 0 across reload.
        const rolledBack = yield* reloaded.session.rollbackThread({
          providerThread: { ...reloaded.providerThread, nativeMetadata: savedAfterSteer ?? null },
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-media-rejoin"),
            appRunOrdinal: 0,
          },
        });
        assert.equal(rolledBack.providerThread.nativeThreadRef?.nativeId, "media-rejoin-2");
        assert.deepEqual(rolledBack.providerThread.nativeMetadata?.acpInlineMedia, {
          sessionId: "media-rejoin-2",
          bytes: 0,
        });

        const afterRollbackReload = yield* openFake(
          "media-rejoin-2",
          rolledBack.providerThread.nativeMetadata ?? undefined,
        );
        const turn4 = makeTurnInput({
          threadId,
          providerThread: afterRollbackReload.providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          ordinal: 5,
          now: yield* DateTime.now,
        });
        yield* afterRollbackReload.session.startTurn({
          ...turn4,
          nativeThreadHasTurns: true,
          message: { ...turn4.message, attachments: [hugeImage] },
        });
        const req4 = yield* Queue.take(afterRollbackReload.requests);
        assert.isTrue(req4.prompt.some((block) => block.type === "image"));
        yield* Deferred.succeed(req4.reply, { mode: "ok" } as const);
        yield* afterRollbackReload.takeThrough((event) => event.type === "turn.terminal");

        // Original attachments on disk were never mutated.
        assert.equal(Number((yield* fs.stat(hugePath)).size), 9 * 1024 * 1024);
        assert.equal(Number((yield* fs.stat(fitPath)).size), 3 * 1024 * 1024);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each([
    { name: "in the turn that waited for it", continuation: false },
    { name: "in a turn of its own", continuation: true },
  ])(
    "agy's answer to its finished command fails at once when the model is busy, $name",
    ({ continuation }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "antigravity-unanswered-" });
        const logs = path.join(directory, "brain", "mock-session-1", ".system_generated", "logs");
        yield* fs.makeDirectory(logs, { recursive: true });
        const opened = yield* openSessionWithRunningCommand({}, undefined, undefined, undefined, {
          directory,
          onPromptEnd: Effect.void,
        });
        const say = (text: string) =>
          opened.send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          });
        yield* opened.startTurn(1, false);
        yield* opened.awaitBackgroundHold;
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        if (continuation) {
          yield* say("Background command finished.");
          yield* opened.send(opened.usage);
          yield* TestClock.adjust("5 seconds");
          yield* opened.throughTerminal;
        }
        // Recorded from agy 1.6: its log ends on what woke it, and no usage_update follows.
        yield* fs.writeFileString(
          path.join(logs, "transcript.jsonl"),
          `${JSON.stringify({
            step_index: 5,
            type: "SYSTEM_MESSAGE",
            content: "priority=MESSAGE_PRIORITY_HIGH",
          })}\n`,
        );
        yield* say(
          "\n⚠ agent executor error: generating and executing: Error 503, Message: The model is overloaded. Please try again later., Status: UNAVAILABLE, Details: []\n",
        );
        if (continuation) {
          yield* opened.awaitOffer;
          yield* opened.startTurn(2, true);
        }
        yield* TestClock.adjust("5 seconds");
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert(terminal?.type === "turn.terminal");
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.threadDisposition, "reusable");
        assert.equal(terminal.failure?.message, "The model is overloaded. Please try again later.");
        assert.equal(opened.acceptedPrompts.length, 1);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each([
    { name: "deferred background command wake with usage", mode: "deferred-with-usage" as const },
    {
      name: "deferred background command wake without usage",
      mode: "deferred-without-usage" as const,
    },
    { name: "provider continuation wake", mode: "continuation-warning" as const },
    { name: "provider continuation wake quoting warning", mode: "continuation-quote" as const },
  ])("handles agy's 24 MiB media limit on $name without replaying external work", ({ mode }) =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({});
      const promptCountBefore = opened.acceptedPrompts.length;
      if (mode === "deferred-with-usage" || mode === "deferred-without-usage") {
        yield* opened.startTurn(1, false);
        yield* opened.awaitBackgroundHold;
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: mediaLimitWarning },
        });
        if (mode === "deferred-with-usage") {
          yield* opened.send(opened.usage);
          yield* TestClock.adjust("5 seconds");
        } else {
          yield* TestClock.adjust("3 minutes");
        }
        const settled = yield* opened.throughTerminal;
        const terminal = settled.at(-1);
        assert.equal(terminal?.type, "turn.terminal");
        if (terminal?.type !== "turn.terminal") return;
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.threadDisposition, "broken");
        assert.notProperty(terminal, "continuationExpected");
        assert.deepInclude(terminal.failure, {
          class: "provider_error",
          code: ANTIGRAVITY_MEDIA_LIMIT_CODE,
          retryable: false,
        });
        const updated = settled.findLast((event) => event.type === "provider_thread.updated");
        assert.ok(updated?.type === "provider_thread.updated");
        assert.equal(
          updated.providerThread.nativeMetadata?.invalidatedAcpSessionId,
          opened.providerThread.nativeThreadRef?.nativeId,
        );
        assert.isFalse(opened.session.canReuseLoadedThread?.(updated.providerThread));
        assert.instanceOf(
          yield* Effect.flip(
            opened.session.resumeThread({ providerThread: updated.providerThread }),
          ),
          ProviderAdapter.ProviderAdapterResumeThreadError,
        );
        // Exactly one prompt (the user's original turn): zero automatic replay.
        assert.equal(opened.acceptedPrompts.length, promptCountBefore + 1);
        return;
      }

      // Finish Turn 1 cleanly, then inject an unsolicited background wake into a continuation turn.
      yield* opened.startTurn(1, false);
      yield* opened.awaitBackgroundHold;
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        toolCallId: opened.command.toolCallId,
        status: "completed",
      });
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Background command finished." },
      });
      yield* opened.send(opened.usage);
      yield* TestClock.adjust("5 seconds");
      const firstSettled = yield* opened.throughTerminal;
      assert.equal(firstSettled.at(-1)?.type, "turn.terminal");
      assert.equal(opened.acceptedPrompts.length, 1);

      const wakeText =
        mode === "continuation-warning"
          ? mediaLimitWarning
          : `Earlier log mentioned "${mediaLimitWarning.trim()}".`;
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: wakeText },
      });
      yield* opened.send(opened.usage);
      yield* opened.awaitOffer;
      yield* opened.startTurn(2, true);
      yield* TestClock.adjust("5 seconds");
      const wakeSettled = yield* opened.throughTerminal;
      const terminal = wakeSettled.at(-1);
      assert.equal(terminal?.type, "turn.terminal");
      if (terminal?.type !== "turn.terminal") return;
      // Provider continuation never sends a new prompt to agy.
      assert.equal(opened.acceptedPrompts.length, 1);

      const updated = wakeSettled.findLast((event) => event.type === "provider_thread.updated");
      assert.ok(updated?.type === "provider_thread.updated");
      if (mode === "continuation-warning") {
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.threadDisposition, "broken");
        assert.notProperty(terminal, "continuationExpected");
        assert.deepInclude(terminal.failure, {
          class: "provider_error",
          code: ANTIGRAVITY_MEDIA_LIMIT_CODE,
          retryable: false,
        });
        assert.equal(
          updated.providerThread.nativeMetadata?.invalidatedAcpSessionId,
          opened.providerThread.nativeThreadRef?.nativeId,
        );
        assert.isFalse(opened.session.canReuseLoadedThread?.(updated.providerThread));
        assert.instanceOf(
          yield* Effect.flip(
            opened.session.resumeThread({ providerThread: updated.providerThread }),
          ),
          ProviderAdapter.ProviderAdapterResumeThreadError,
        );
      } else {
        assert.equal(terminal.status, "completed");
        assert.equal(terminal.threadDisposition, "reusable");
        assert.isUndefined(updated.providerThread.nativeMetadata?.invalidatedAcpSessionId);
      }
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "retires the session when session/prompt rejects with a JSON-RPC media-limit error",
    () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const instanceId = ProviderInstanceId.make("antigravity-rpc-media-limit");
        const threadId = ThreadId.make("thread-antigravity-rpc-media-limit");
        const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: host.paths.baseDir,
        });
        let promptCalls = 0;
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: () =>
            Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
              Effect.provide(
                Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
                  processContainment: "none",
                  start: () =>
                    Effect.succeed({
                      sessionId: "rpc-media-limit-session",
                      modelConfigId: undefined,
                      sessionSetupResult: { sessionId: "rpc-media-limit-session" },
                      initializeResult: {
                        protocolVersion: 1,
                        agentInfo: { name: "agy", version: "1.5.31" },
                        agentCapabilities: { sessionCapabilities: { resume: {} } },
                      },
                    }),
                  setMode: () => Effect.succeed({}),
                  getModeState: Effect.undefined,
                  getConfigOptions: Effect.succeed([]),
                  getEvents: () => Stream.empty,
                  drainEvents: Effect.void,
                  handleReadTextFile: () => Effect.void,
                  handleRequestPermission: () => Effect.void,
                  handleElicitation: () => Effect.void,
                  handleSessionUpdate: () => Effect.void,
                  prompt: (_payload, options) =>
                    Effect.gen(function* () {
                      promptCalls += 1;
                      if (options?.dispatched)
                        yield* Deferred.succeed(options.dispatched, undefined);
                      return yield* new EffectAcpErrors.AcpRequestError({
                        code: -32603,
                        errorMessage: "Internal error",
                        data: { details: mediaLimitDetail },
                      });
                    }),
                }),
              ),
            ),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-rpc-media-limit"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            ordinal: 1,
            now: yield* DateTime.now,
          }),
        );
        const events = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const terminal = events.at(-1);
        assert.equal(terminal?.type, "turn.terminal");
        if (terminal?.type !== "turn.terminal") return;
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.threadDisposition, "broken");
        assert.deepInclude(terminal.failure, {
          class: "provider_error",
          code: ANTIGRAVITY_MEDIA_LIMIT_CODE,
          retryable: false,
        });
        const updated = events.findLast((event) => event.type === "provider_thread.updated");
        assert.ok(updated?.type === "provider_thread.updated");
        assert.equal(
          updated.providerThread.nativeMetadata?.invalidatedAcpSessionId,
          "rpc-media-limit-session",
        );
        assert.isFalse(session.canReuseLoadedThread?.(updated.providerThread));
        assert.instanceOf(
          yield* Effect.flip(session.resumeThread({ providerThread: updated.providerThread })),
          ProviderAdapter.ProviderAdapterResumeThreadError,
        );
        assert.equal(promptCalls, 1);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});
