import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  ProviderThreadId,
  ProviderTurnId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { GrokSettings } from "@t3tools/provider-grok/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as EffectAcpErrors from "effect-acp/errors";
import { xAiRateLimitedErrorCode } from "@t3tools/provider-grok/testing";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProjectStore from "../ProjectStore.ts";
import { buildInitialGrokProviderSnapshot } from "@t3tools/provider-grok/testing";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as RuntimePolicy from "../RuntimePolicy.ts";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import {
  AcpProviderCapabilitiesV2,
  acpCompletedTurnShouldTerminalizeTool,
  acpSubagentStatusBlocksTurnSettlement,
  acpSupportsImagePrompts,
} from "@t3tools/provider-acp/server/adapter";
import {
  makeGrokAcpAdapterFlavor,
  makeGrokAdapterV2,
  GrokProviderCapabilitiesV2,
  GROK_PROVIDER,
} from "@t3tools/provider-grok/testing";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";

const LAUNCH_TEST_GROK_SETTINGS = Schema.decodeSync(GrokSettings)({
  binaryPath: "grok-launch-test",
});

function permissionRequest(
  kind: EffectAcpSchema.ToolKind,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ],
    toolCall: {
      toolCallId: "tool-1",
      title: "Test tool",
      kind,
    },
  };
}

function runtimePolicy(input: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}) {
  return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode,
    interactionMode: "default",
    cwd: "/workspace",
    ...(input.approvalPolicy === undefined ? {} : { approvalPolicy: input.approvalPolicy }),
    ...(input.sandboxPolicy === undefined ? {} : { sandboxPolicy: input.sandboxPolicy }),
  });
}

describe("acpSubagentStatusBlocksTurnSettlement", () => {
  it("blocks settlement for pending and running subagents", () => {
    assert.isTrue(acpSubagentStatusBlocksTurnSettlement("pending"));
    assert.isTrue(acpSubagentStatusBlocksTurnSettlement("running"));
  });

  it("does not block settlement for terminal subagents", () => {
    assert.isFalse(acpSubagentStatusBlocksTurnSettlement("cancelled"));
    assert.isFalse(acpSubagentStatusBlocksTurnSettlement("completed"));
    assert.isFalse(acpSubagentStatusBlocksTurnSettlement("failed"));
    assert.isFalse(acpSubagentStatusBlocksTurnSettlement("interrupted"));
  });
});

describe("GrokAdapterV2 capabilities", () => {
  it("rejects invalid Grok context metadata and ignores aggregate turn usage", () => {
    const flavor = makeGrokAcpAdapterFlavor(
      {
        makeRuntime: () => Effect.never,
      } as unknown as Parameters<typeof makeGrokAcpAdapterFlavor>[0],
      "/home/ada",
    );
    assert.isDefined(flavor.extractContextUsage);
    for (const totalTokens of [-1, 1.5, "42000", Number.MAX_SAFE_INTEGER + 1]) {
      const notification = {
        sessionId: "grok-context-session",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
        _meta: { totalTokens },
      } as unknown as EffectAcpSchema.SessionNotification;
      assert.isUndefined(flavor.extractContextUsage(notification, null));
    }
    const aggregateUsage = {
      sessionId: "grok-context-session",
      update: {
        sessionUpdate: "turn_completed",
        usage: { inputTokens: 90_000, outputTokens: 2_000, modelCalls: 12 },
      },
    } as unknown as EffectAcpSchema.SessionNotification;
    assert.isUndefined(flavor.extractContextUsage(aggregateUsage, null));
  });

  it.effect.each(["queued", "wrapped", "refused", "unsupported"] as const)(
    "uses native interjection without cancel for %s",
    (status) =>
      Effect.gen(function* () {
        const calls: Array<{ method: string; payload: unknown }> = [];
        const runtime = {
          request: (method: string, payload: unknown) => {
            calls.push({ method, payload });
            return status === "unsupported"
              ? Effect.fail(
                  new EffectAcpErrors.AcpRequestError({
                    code: -32601,
                    errorMessage: "Method not found",
                  }),
                )
              : Effect.succeed(
                  status === "wrapped" ? { result: { status: "queued" } } : { status },
                );
          },
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
        const flavor = makeGrokAcpAdapterFlavor(
          { makeRuntime: () => Effect.never } as unknown as Parameters<
            typeof makeGrokAcpAdapterFlavor
          >[0],
          "/tmp/grok-test",
        );
        const result = yield* flavor.steer!({
          runtime,
          sessionId: "native-session",
          text: "Check the parser",
          providerThreadId: ProviderThreadId.make("thread"),
          providerTurnId: ProviderTurnId.make("turn"),
          messageId: MessageId.make("message"),
          toolRunning: false,
          turnOver: { await: Effect.never, isDone: Effect.succeed(false) },
        }).pipe(Effect.result);
        assert.deepEqual(
          calls.map((call) => call.method),
          status === "unsupported" ? ["_x.ai/interject", "x.ai/interject"] : ["_x.ai/interject"],
        );
        assert.deepEqual(calls[0]?.payload, {
          sessionId: "native-session",
          text: "Check the parser",
          interjectionId: "message",
        });
        if (status === "queued" || status === "wrapped") assert.equal(result._tag, "Success");
        else {
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure")
            assert.equal(result.failure._tag, "ProviderAdapterSteerRunUnsupportedError");
        }
      }),
  );
  it("preserves Grok's rate-limit stop and distinguishes other prompt failures", () => {
    const flavor = makeGrokAcpAdapterFlavor(
      {
        makeRuntime: () => Effect.never,
      } as unknown as Parameters<typeof makeGrokAcpAdapterFlavor>[0],
      "/home/ada",
    );
    const limit = flavor.promptFailure?.(
      new EffectAcpErrors.AcpRequestError({
        code: xAiRateLimitedErrorCode,
        errorMessage: "Grok usage limit reached. Try again later.",
      }),
    );
    assert.equal(limit?.class, "usage_limit");
    assert.equal(limit?.code, String(xAiRateLimitedErrorCode));
    assert.equal(limit?.message, "Grok usage limit reached. Try again later.");
    assert.equal(
      flavor.promptFailure?.(
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: "Internal error",
        }),
      ).class,
      "provider_error",
    );
    assert.equal(
      flavor.promptFailure?.(new Error("Rate limit mentioned in an ordinary error")).class,
      "provider_error",
    );
  });

  it("wires hard Stop teardown but soft non-Stop interrupts in the constructor flavor", () => {
    const flavor = makeGrokAcpAdapterFlavor(
      {
        makeRuntime: () => Effect.never,
      } as unknown as Parameters<typeof makeGrokAcpAdapterFlavor>[0],
      "/home/ada",
    );

    assert.isFalse(flavor.interruptPromptOnCancel);
    // User Stop (requestRuntimeRestart) keeps the hard process-group kill and
    // respawn: Grok cancel is detach-and-continue, so only a process kill
    // stops the work.
    assert.isTrue(flavor.restartRuntimeAfterInterrupt);
    assert.isTrue(flavor.terminateRuntimeProcessGroupOnInterrupt);
    // Non-Stop interrupts (steering, restart_active) reuse the process and
    // session; the cancelled work backgrounds and the model decides its fate.
    assert.isUndefined(flavor.restartRuntimeOnEveryInterrupt);
    assert.isTrue(flavor.preserveRuntimeOnSettledInterrupt);
  });

  it("terminalizes only foreground tools under the actual Grok flavor", () => {
    const flavor = makeGrokAcpAdapterFlavor(
      {
        makeRuntime: () => Effect.never,
      } as unknown as Parameters<typeof makeGrokAcpAdapterFlavor>[0],
      "/home/ada",
    );
    const foreground = {
      toolCallId: "foreground-1",
      title: "Terminal",
      status: "inProgress" as const,
      data: {
        rawInput: { command: "true" },
        rawOutput: { type: "Bash", exit_code: 0 },
      },
    };
    const monitor = {
      toolCallId: "monitor-1",
      title: "Monitor",
      status: "inProgress" as const,
      data: {
        rawInput: { variant: "Monitor", command: "sleep 30" },
        rawOutput: {
          type: "Monitor",
          taskId: "019f44b8-8e98-7c80-a40e-df1e26a5f9e3",
        },
      },
    };
    const subagent = {
      toolCallId: "subagent-1",
      title: "Task",
      status: "inProgress" as const,
      data: {
        rawInput: {
          description: "Inspect interrupt handling",
          prompt: "Review the adapter.",
          subagent_type: "generalPurpose",
        },
      },
    };

    assert.isTrue(acpCompletedTurnShouldTerminalizeTool(foreground, flavor));
    assert.isFalse(acpCompletedTurnShouldTerminalizeTool(monitor, flavor));
    assert.isFalse(acpCompletedTurnShouldTerminalizeTool(subagent, flavor));
  });

  it("keeps optional protocol features conservative until a flavor or handshake confirms them", () => {
    assert.isFalse(AcpProviderCapabilitiesV2.sessions.supportsModelSwitchInSession);
    assert.isFalse(AcpProviderCapabilitiesV2.sessions.supportsRuntimeModeSwitchInSession);
    assert.isFalse(AcpProviderCapabilitiesV2.threads.canReadThreadSnapshot);
    assert.isFalse(AcpProviderCapabilitiesV2.tools.supportsMcpTools);
  });

  it("reports that an ACP rewind starts a new session, for Grok too", () => {
    assert.isTrue(AcpProviderCapabilitiesV2.threads.rollbackStartsNewSession);
    assert.isTrue(GrokProviderCapabilitiesV2.threads.rollbackStartsNewSession);
  });

  it("overrides ACP image capability false so screenshot attachments can prompt", () => {
    // Handshake alone would refuse attachments (Grok advertises image:false).
    assert.isFalse(
      acpSupportsImagePrompts({
        negotiatedImage: false,
      }),
    );
    // Flavor override unblocks image content blocks for Grok.
    assert.isTrue(
      acpSupportsImagePrompts({
        flavorSupportsImagePrompts: true,
        negotiatedImage: false,
      }),
    );
    assert.isTrue(
      acpSupportsImagePrompts({
        negotiatedImage: true,
      }),
    );
  });

  it("declares Grok Task envelopes as native subagents", () => {
    assert.isFalse(GrokProviderCapabilitiesV2.threads.canForkThread);
    assert.isTrue(GrokProviderCapabilitiesV2.subagents.supportsSubagents);
    assert.isTrue(GrokProviderCapabilitiesV2.subagents.exposesSubagentThreadIds);
    assert.isTrue(GrokProviderCapabilitiesV2.subagents.emitsSubagentLifecycle);
    assert.isTrue(GrokProviderCapabilitiesV2.turns.supportsActiveSteering);
    assert.isTrue(GrokProviderCapabilitiesV2.turns.supportsInterrupt);
    assert.isTrue(GrokProviderCapabilitiesV2.turns.supportsSteeringByInterruptRestart);
    assert.isTrue(GrokProviderCapabilitiesV2.context.supportsFullThreadHandoff);
  });

  it("declares the optional ACP features verified by the Grok handshake", () => {
    assert.isTrue(GrokProviderCapabilitiesV2.sessions.supportsModelSwitchInSession);
    assert.isTrue(GrokProviderCapabilitiesV2.threads.canReadThreadSnapshot);
    assert.isTrue(GrokProviderCapabilitiesV2.tools.supportsMcpTools);
    assert.isTrue(GrokProviderCapabilitiesV2.checkpointing.providerCanReadConversationSnapshot);
  });
});

describe("ACP permission policy", () => {
  it("honors explicit on-request approval over full-access runtime mode", () => {
    assert.equal(
      acpPermissionDisposition(
        runtimePolicy({
          runtimeMode: "full-access",
          approvalPolicy: "on-request",
          sandboxPolicy: { type: "readOnly" },
        }),
        permissionRequest("execute"),
      ),
      "ask",
    );
  });

  it("rejects mutating escalation under a non-interactive read-only policy", () => {
    const policy = runtimePolicy({
      runtimeMode: "full-access",
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly" },
    });
    assert.equal(acpPermissionDisposition(policy, permissionRequest("execute")), "deny");
    assert.equal(acpPermissionDisposition(policy, permissionRequest("edit")), "deny");
    assert.equal(acpPermissionDisposition(policy, permissionRequest("read")), "allow");
  });

  it("auto-approves requests only when the resolved policy permits them", () => {
    assert.equal(
      acpPermissionDisposition(
        runtimePolicy({
          runtimeMode: "full-access",
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        }),
        permissionRequest("execute"),
      ),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        runtimePolicy({ runtimeMode: "approval-required" }),
        permissionRequest("edit"),
      ),
      "ask",
    );
    assert.equal(
      acpPermissionDisposition(
        runtimePolicy({ runtimeMode: "approval-required" }),
        permissionRequest("read"),
      ),
      "allow",
    );
  });
});

describe("Grok permission prompts", () => {
  const disposition = makeGrokAcpAdapterFlavor(
    {
      makeRuntime: () => Effect.never,
    } as unknown as Parameters<typeof makeGrokAcpAdapterFlavor>[0],
    "/home/ada",
  ).permissionDisposition;

  // grok_auto_blocked_command replays Auto end to end. When an explicit policy
  // launches Grok asking instead, T3's policy still answers its prompts.
  it("leaves Auto prompts to the user unless an explicit policy launched Grok asking", () => {
    assert.equal(
      disposition?.(runtimePolicy({ runtimeMode: "auto" }), permissionRequest("read")),
      "ask",
    );
    const readOnly = runtimePolicy({
      runtimeMode: "auto",
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly" },
    });
    assert.equal(disposition?.(readOnly, permissionRequest("execute")), "deny");
    assert.equal(
      disposition?.(runtimePolicy({ runtimeMode: "approval-required" }), permissionRequest("edit")),
      "ask",
    );
  });
});

describe("Grok launch permission mode", () => {
  const layerHost = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));
  const layerTest = Layer.mergeAll(
    NodeServices.layer,
    IdAllocator.layer,
    McpProviderSessions.layer,
    layerHost,
  );

  // Opens a session through the adapter's own Grok runtime factory and returns
  // the argv it tried to launch. The spawn fails after recording, so no
  // process starts.
  const launchArgs = (runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy) =>
    Effect.gen(function* () {
      const launches: Array<ReadonlyArray<string>> = [];
      const childProcessSpawner = ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") launches.push(command.args);
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "grok-launch-test",
            method: "spawn",
          }),
        );
      });
      const instanceId = ProviderInstanceId.make("grok-launch-test");
      const adapter = yield* makeGrokAdapterV2({
        instanceId,
        settings: LAUNCH_TEST_GROK_SETTINGS,
        environment: {},
        hostPlatform: "darwin",
        selfInvocation: yield* resolveSelfInvocation(),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner));
      yield* adapter
        .openSession({
          threadId: ThreadId.make("grok-launch-test"),
          providerSessionId: ProviderSessionId.make("grok-launch-test"),
          modelSelection: { instanceId, model: "grok-build" },
          runtimePolicy,
        })
        .pipe(Effect.scoped, Effect.ignore);
      return launches;
    }).pipe(
      // Keep the launch argv unwrapped by the Linux cgroup shim.
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provide(layerTest),
    );

  const policy = (
    runtimeMode: RuntimeMode,
    override: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {},
  ) =>
    ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode,
      interactionMode: "default",
      cwd: process.cwd(),
      ...override,
    });

  it.effect.each(
    (
      [
        ["approval-required", ["--permission-mode", "default", "agent", "stdio"]],
        ["auto", ["--permission-mode", "auto", "agent", "stdio"]],
        ["full-access", ["agent", "--always-approve", "stdio"]],
      ] as const
    ).map(([runtimeMode, args]) => [runtimeMode, args.join(" "), args] as const),
  )("launches %s threads with %s", ([runtimeMode, , args]) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* launchArgs(policy(runtimeMode)), [args]);
    }),
  );

  it.effect("launches a thread stored as Auto-accept edits asking", () =>
    Effect.gen(function* () {
      // The policy the orchestrator resolves from Grok's own provider snapshot.
      const snapshot = yield* buildInitialGrokProviderSnapshot(LAUNCH_TEST_GROK_SETTINGS);
      const instanceId = ProviderInstanceId.make("grok-launch-test");
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("grok-launch-test");
      const modelSelection = { instanceId, model: "grok-build" } as const;
      const resolved = yield* Effect.gen(function* () {
        const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
        return yield* runtimePolicy.resolve({
          thread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("grok-launch-test"),
            title: "Grok launch test",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            activeProviderThreadId: null,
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
          modelSelection,
        });
      }).pipe(
        Effect.provide(
          RuntimePolicy.layerFromProjectStore.pipe(
            Layer.provide(
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () => Effect.die("the thread has a worktree"),
              }),
            ),
            Layer.provide(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: () =>
                  Effect.succeed({
                    snapshot: { getSnapshot: Effect.succeed(snapshot) },
                  } as ProviderInstance),
              }),
            ),
          ),
        ),
      );
      assert.equal(resolved.runtimeMode, "approval-required");
      assert.deepEqual(yield* launchArgs(resolved), [
        ["--permission-mode", "default", "agent", "stdio"],
      ]);
    }),
  );

  it.effect("launches asking when an explicit approval or sandbox policy governs the thread", () =>
    Effect.gen(function* () {
      const asking = [["--permission-mode", "default", "agent", "stdio"]];
      assert.deepEqual(
        yield* launchArgs(
          policy("full-access", {
            approvalPolicy: "never",
            sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          }),
        ),
        asking,
      );
      assert.deepEqual(
        yield* launchArgs(policy("full-access", { approvalPolicy: "on-request" })),
        asking,
      );
    }),
  );

  it.effect("treats an unfinished ACP checklist update as a completed snapshot", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const replayDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-grok-todo-snapshot-",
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
          provider: GROK_PROVIDER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "grok-unfinished-todo-snapshot",
          entries: [
            outbound("initialize"),
            answer("initialize", {
              protocolVersion: 1,
              agentCapabilities: { loadSession: false },
              authMethods: [{ id: "test", name: "Test" }],
            }),
            outbound("session/new"),
            answer("session/new", {
              sessionId: "agent-session",
              models: {
                currentModelId: "grok-build",
                availableModels: [
                  {
                    modelId: "grok-build",
                    name: "Grok Build",
                    _meta: { totalContextTokens: 272_000 },
                  },
                ],
              },
            }),
            outbound("session/prompt"),
            notification("session/update", {
              sessionId: "agent-session",
              _meta: { isReplay: true, totalTokens: 37_115 },
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "earlier answer" },
              },
            }),
            notification("session/update", {
              sessionId: "agent-session",
              _meta: { totalTokens: 42_731 },
              update: {
                sessionUpdate: "plan",
                entries: [
                  { content: "Started step", priority: "medium", status: "in_progress" },
                  { content: "Later step", priority: "medium", status: "pending" },
                ],
              },
            }),
            notification("session/update", {
              sessionId: "agent-session",
              _meta: { isReplay: true, totalTokens: 8_111 },
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "stale history" },
              },
            }),
            answer("session/prompt", { stopReason: "end_turn" }),
          ] as never,
        },
        GROK_PROVIDER,
      );
      const instanceId = ProviderInstanceId.make("grok-todo-snapshot");
      const adapter = yield* makeGrokAdapterV2({
        instanceId,
        settings: LAUNCH_TEST_GROK_SETTINGS,
        environment: {},
        hostPlatform: "darwin",
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: makeAcpReplayRuntime({
          transcript,
          statusPath,
          scriptPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
          ),
          childProcessSpawner,
          fileSystem,
        }),
      });
      const threadId = ThreadId.make("thread-grok-todo-snapshot");
      const modelSelection = { instanceId, model: "grok-build" } as const;
      const runtimePolicy = policy("full-access", { cwd: replayDir });
      const events = yield* Effect.gen(function* () {
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-grok-todo-snapshot"),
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
            modelSelection,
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
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.contextUsage?.usedTokens === 37_115 &&
            event.providerThread.contextUsage.maxTokens === 272_000,
        ),
        "Grok's replay reports the restored context before the first live update",
      );
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.contextUsage?.usedTokens === 42_731 &&
            event.providerThread.contextUsage.maxTokens === 272_000,
        ),
      );
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.contextUsage?.usedTokens === 8_111,
        ),
        "live usage wins over trailing replay",
      );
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
});
