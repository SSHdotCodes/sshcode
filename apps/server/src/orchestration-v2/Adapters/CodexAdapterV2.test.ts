import * as NodeOS from "node:os";

import { parseGoalCommand } from "@t3tools/provider-core/server/goalCommand";
import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { registerAgentBehavior } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  makeProviderTextDeltaCoalescer,
  type ProviderTextDeltaUpdate,
} from "./ProviderTextDeltaCoalescer.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  CheckpointId,
  ContextHandoffId,
  CodexSettings,
  DEFAULT_AGENT_BEHAVIOR,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProjectId,
  type ProviderApprovalDecision,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  RunAttemptId,
  RunId,
  RuntimeMode,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexError from "effect-codex-app-server/errors";
import * as CodexReplay from "effect-codex-app-server/replay";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@t3tools/shared/mcpApp";
import { runtimeModeEnforcementLabel } from "@t3tools/shared/runtimeModeEnforcement";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH } from "@t3tools/shared/toolOutput";
import { projectTurnItemForDetail, projectTurnItemForWire } from "../WireProjection.ts";
import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import packageJson from "../../../package.json" with { type: "json" };
import * as ServerConfig from "../../config.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import { makeProviderEventRoutingState, routeProviderEvent } from "../RunExecutionService.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import { makeReplayServerConfig, withCodexReplayChildMetadata } from "./CodexAdapterV2.testkit.ts";
import * as CodexAdapterV2Testkit from "./CodexAdapterV2.testkit.ts";

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const replayTranscriptJson = Schema.fromJsonString(CodexReplay.CodexAppServerReplayTranscript);
const encodeReplayTranscriptJson = Schema.encodeEffect(replayTranscriptJson);
const decodeReplayTranscriptJson = Schema.decodeUnknownEffect(replayTranscriptJson);
const encodeStringJson = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const isAdapterEventStreamError = Schema.is(ProviderAdapter.ProviderAdapterEventStreamError);

describe("Codex context usage compatibility", () => {
  const previous: ModelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6-astra",
  };
  it("retains measured usage for reasoning-only changes in either direction", () => {
    const low: ModelSelection = { ...previous, options: [{ id: "reasoningEffort", value: "low" }] };
    assert.isTrue(CodexAdapterV2.canReuseCodexContextUsage(previous, low));
    assert.isTrue(CodexAdapterV2.canReuseCodexContextUsage(low, previous));
    assert.isTrue(
      CodexAdapterV2.canReuseCodexContextUsage(low, {
        ...low,
        options: [{ id: "reasoningEffort", value: "high" }],
      }),
    );
  });
  it("invalidates usage for model, instance, context-window and unknown option changes", () => {
    for (const next of [
      { ...previous, model: "other-model" },
      { ...previous, instanceId: ProviderInstanceId.make("other-codex") },
      { ...previous, options: [{ id: "contextWindow", value: "32k" }] },
      { ...previous, options: [{ id: "customOption", value: "value" }] },
    ])
      assert.isFalse(CodexAdapterV2.canReuseCodexContextUsage(previous, next));
  });
});

describe("CodexAdapterV2 file change approvals", () => {
  it("includes sorted file operations and renamed paths even with a reason", () => {
    const fileChanges = {
      "/tmp/removed.md": { type: "delete" as const, content: "gone" },
      "/tmp/added.ts": { type: "add" as const, content: "export {};" },
      "/tmp/moved.ts": {
        type: "update" as const,
        unified_diff: "@@",
        move_path: "/tmp/renamed.ts",
      },
    };
    assert.equal(
      CodexAdapterV2.codexFileChangeApprovalPrompt({
        reason: "  Update configuration. ",
        fileChanges,
      }),
      "add /tmp/added.ts\nupdate /tmp/moved.ts -> /tmp/renamed.ts\ndelete /tmp/removed.md\nUpdate configuration.",
    );
    assert.equal(
      CodexAdapterV2.codexFileChangeApprovalPrompt({ reason: " ", fileChanges }),
      "add /tmp/added.ts\nupdate /tmp/moved.ts -> /tmp/renamed.ts\ndelete /tmp/removed.md",
    );
  });

  it("falls back to a nonblank grant root and omits empty details", () => {
    assert.equal(
      CodexAdapterV2.codexFileChangeApprovalPrompt({ reason: " ", grantRoot: " /workspace " }),
      "/workspace",
    );
    assert.equal(
      CodexAdapterV2.codexFileChangeApprovalPrompt({ fileChanges: {}, grantRoot: "/workspace" }),
      "/workspace",
    );
    assert.isUndefined(
      CodexAdapterV2.codexFileChangeApprovalPrompt({
        reason: " ",
        grantRoot: " ",
        fileChanges: {},
      }),
    );
  });

  it("shows every patch path", () => {
    const fileChanges = Object.fromEntries(
      Array.from({ length: 25 }, (_, index) => [
        `/tmp/file-${String(index).padStart(2, "0")}.ts`,
        { type: "add" as const, content: "" },
      ]),
    );
    const detail = CodexAdapterV2.codexFileChangeApprovalPrompt({ fileChanges });
    assert.equal(detail?.split("\n").length, 25);
    assert.isTrue(detail?.startsWith("add /tmp/file-00.ts") ?? false);
    assert.isTrue(detail?.endsWith("add /tmp/file-24.ts") ?? false);
  });

  it("uses the matching started item's paths when the request has only a reason", () => {
    assert.equal(
      CodexAdapterV2.codexFileChangeApprovalPrompt({ reason: "Update configuration." }, [
        { path: "a.ts", kind: { type: "update", move_path: "b.ts" } },
      ]),
      "update a.ts -> b.ts\nUpdate configuration.",
    );
  });
});

describe("CodexAdapterV2 context usage", () => {
  it("uses the current context rather than cumulative processed tokens", () => {
    const usage = CodexAdapterV2.codexProviderTurnTokenUsage(
      {
        total: {
          totalTokens: 180_000,
          inputTokens: 160_000,
          cachedInputTokens: 20_000,
          outputTokens: 20_000,
          reasoningOutputTokens: 5_000,
        },
        last: {
          totalTokens: 50_000,
          inputTokens: 45_000,
          cachedInputTokens: 10_000,
          outputTokens: 5_000,
          reasoningOutputTokens: 1_000,
        },
        modelContextWindow: 200_000,
      },
      "2026-08-29T00:00:00.000Z",
    );

    assert.deepEqual(usage, {
      usedTokens: 50_000,
      maxTokens: 200_000,
      inputTokens: 45_000,
      cachedInputTokens: 10_000,
      outputTokens: 5_000,
      reasoningOutputTokens: 1_000,
      updatedAt: "2026-08-29T00:00:00.000Z",
    });
  });
});

describe("CodexAdapterV2 assistant message streaming", () => {
  it.effect("makes accumulated assistant text visible after the bounded flush interval", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<
        ReadonlyArray<{
          readonly turnId: string;
          readonly itemId: string;
          readonly text: string;
          readonly completed: boolean;
        }>
      >([]);
      const coalescer = yield* makeProviderTextDeltaCoalescer({
        flushIntervalMs: 50,
        emit: (update) => Ref.update(updates, (current) => [...current, update]),
      });

      yield* coalescer.append({ turnId: "turn-1", itemId: "message-1", delta: "partial" });
      assert.deepEqual(yield* Ref.get(updates), []);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;

      assert.deepEqual(yield* Ref.get(updates), [
        {
          turnId: "turn-1",
          itemId: "message-1",
          text: "partial",
          completed: false,
        },
      ]);
    }),
  );

  it.effect("coalesces multiple token deltas into one assistant update per interval", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<ReadonlyArray<ProviderTextDeltaUpdate>>([]);
      const coalescer = yield* makeProviderTextDeltaCoalescer({
        flushIntervalMs: 50,
        emit: (update) => Ref.update(updates, (current) => [...current, update]),
      });

      yield* coalescer.append({ turnId: "turn-1", itemId: "message-1", delta: "one" });
      yield* coalescer.append({ turnId: "turn-1", itemId: "message-1", delta: " two" });
      yield* coalescer.append({ turnId: "turn-1", itemId: "message-1", delta: " three" });
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;

      assert.deepEqual(yield* Ref.get(updates), [
        {
          turnId: "turn-1",
          itemId: "message-1",
          text: "one two three",
          completed: false,
        },
      ]);
    }),
  );

  it.effect("flushes buffered text synchronously before item and turn completion", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<ReadonlyArray<ProviderTextDeltaUpdate>>([]);
      const coalescer = yield* makeProviderTextDeltaCoalescer({
        flushIntervalMs: 50,
        emit: (update) => Ref.update(updates, (current) => [...current, update]),
      });

      yield* coalescer.append({ turnId: "turn-1", itemId: "message-1", delta: "item final" });
      const completedText = yield* coalescer.complete({
        turnId: "turn-1",
        itemId: "message-1",
      });
      yield* coalescer.append({ turnId: "turn-1", itemId: "message-2", delta: "turn final" });
      yield* coalescer.flushTurn("turn-1");

      assert.equal(completedText, "item final");
      assert.deepEqual(yield* Ref.get(updates), [
        { turnId: "turn-1", itemId: "message-1", text: "item final", completed: true },
        { turnId: "turn-1", itemId: "message-2", text: "turn final", completed: true },
      ]);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;
      assert.equal((yield* Ref.get(updates)).length, 2);
    }),
  );

  it.effect("retains buffered text until completion updates are emitted", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<ReadonlyArray<ProviderTextDeltaUpdate>>([]);
      const failNext = yield* Ref.make(true);
      const coalescer = yield* makeProviderTextDeltaCoalescer({
        flushIntervalMs: 50,
        emit: (update) =>
          Ref.getAndSet(failNext, false).pipe(
            Effect.flatMap((shouldFail) =>
              shouldFail
                ? Effect.die("projection unavailable")
                : Ref.update(updates, (current) => [...current, update]),
            ),
          ),
      });

      yield* coalescer.append({ turnId: "turn-1", itemId: "message-1", delta: "turn final" });
      const failedFlush = yield* coalescer.flushTurn("turn-1").pipe(Effect.exit);
      assert.equal(failedFlush._tag, "Failure");
      yield* coalescer.flushTurn("turn-1");

      yield* coalescer.append({ turnId: "turn-1", itemId: "message-2", delta: "item final" });
      yield* Ref.set(failNext, true);
      const failedComplete = yield* coalescer
        .complete({ turnId: "turn-1", itemId: "message-2" })
        .pipe(Effect.exit);
      assert.equal(failedComplete._tag, "Failure");
      const completedText = yield* coalescer.complete({
        turnId: "turn-1",
        itemId: "message-2",
      });

      assert.equal(completedText, "item final");
      assert.deepEqual(yield* Ref.get(updates), [
        { turnId: "turn-1", itemId: "message-1", text: "turn final", completed: true },
        { turnId: "turn-1", itemId: "message-2", text: "item final", completed: true },
      ]);
    }),
  );

  it.effect("can discard an empty completion without emitting an assistant update", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<ReadonlyArray<ProviderTextDeltaUpdate>>([]);
      const coalescer = yield* makeProviderTextDeltaCoalescer({
        flushIntervalMs: 50,
        emit: (update) => Ref.update(updates, (current) => [...current, update]),
      });

      yield* coalescer.append({ turnId: "turn-1", itemId: "message-1", delta: "" });
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;
      const completedText = yield* coalescer.complete({
        turnId: "turn-1",
        itemId: "message-1",
        finalText: "",
        emitEmpty: false,
      });

      assert.equal(completedText, "");
      assert.deepEqual(yield* Ref.get(updates), []);

      yield* coalescer.append({ turnId: "turn-1", itemId: "message-2", delta: "buffered" });
      assert.equal(
        yield* coalescer.complete({
          turnId: "turn-1",
          itemId: "message-2",
          emitEmpty: false,
        }),
        "buffered",
      );
      assert.deepEqual(yield* Ref.get(updates), [
        {
          turnId: "turn-1",
          itemId: "message-2",
          text: "buffered",
          completed: true,
        },
      ]);
    }),
  );

  it.effect("treats explicit empty final text as authoritative over buffered deltas", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<ReadonlyArray<ProviderTextDeltaUpdate>>([]);
      const coalescer = yield* makeProviderTextDeltaCoalescer({
        flushIntervalMs: 50,
        emit: (update) => Ref.update(updates, (current) => [...current, update]),
      });

      yield* coalescer.append({
        turnId: "turn-1",
        itemId: "message-1",
        delta: "stale buffered text",
      });
      const completedText = yield* coalescer.complete({
        turnId: "turn-1",
        itemId: "message-1",
        finalText: "",
      });

      assert.equal(completedText, "");
      assert.deepEqual(yield* Ref.get(updates), [
        {
          turnId: "turn-1",
          itemId: "message-1",
          text: "",
          completed: true,
        },
      ]);
    }),
  );
});

describe("CodexAdapterV2 runtime policy", () => {
  it.effect("keeps the Codex picker labels aligned with the turn sandbox", () =>
    Effect.gen(function* () {
      const labelBySandboxType = {
        readOnly: "Codex sandbox: commands can read, not write.",
        workspaceWrite: "Codex sandbox: writes only in this chat's folders, no network.",
        dangerFullAccess: "No sandbox.",
        externalSandbox: undefined,
      };

      for (const runtimeMode of RuntimeMode.literals) {
        const { sandboxPolicy } = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: "native-sandbox-label",
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: { runtimeMode, interactionMode: "default", cwd: null },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          chatTempDir: "/tmp/test-chat",
        });
        assert.equal(
          runtimeModeEnforcementLabel("codex", runtimeMode),
          sandboxPolicy && labelBySandboxType[sandboxPolicy.type],
          runtimeMode,
        );
        if (sandboxPolicy?.type === "workspaceWrite") {
          assert.isTrue(sandboxPolicy.writableRoots?.includes("/tmp/test-chat"));
          assert.notEqual(sandboxPolicy.networkAccess, true);
        }
      }
    }),
  );

  it.effect("derives concrete Codex turn policies from every SSHCode runtime mode", () =>
    Effect.gen(function* () {
      const build = (
        runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
      ) =>
        CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: `native-${runtimeMode}`,
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: {
            runtimeMode,
            interactionMode: "default",
            cwd: null,
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
        });

      const approvalRequired = yield* build("approval-required");
      const autoAcceptEdits = yield* build("auto-accept-edits");
      const auto = yield* build("auto");
      const fullAccess = yield* build("full-access");

      assert.equal(approvalRequired.approvalPolicy, "untrusted");
      assert.equal(approvalRequired.approvalsReviewer, "user");
      assert.equal(approvalRequired.sandboxPolicy?.type, "readOnly");
      assert.equal(autoAcceptEdits.approvalPolicy, "on-request");
      assert.equal(autoAcceptEdits.approvalsReviewer, "user");
      assert.equal(autoAcceptEdits.sandboxPolicy?.type, "workspaceWrite");
      assert.equal(auto.approvalPolicy, "on-request");
      assert.equal(auto.approvalsReviewer, "auto_review");
      assert.equal(auto.sandboxPolicy?.type, "workspaceWrite");
      assert.deepEqual(fullAccess.approvalPolicy, {
        granular: {
          mcp_elicitations: true,
          request_permissions: false,
          rules: false,
          sandbox_approval: false,
          skill_approval: false,
        },
      });
      assert.equal(fullAccess.approvalsReviewer, "user");
      assert.equal(fullAccess.sandboxPolicy?.type, "dangerFullAccess");
    }),
  );

  it.effect("says full access in one line instead of Codex's list of approved commands", () =>
    Effect.gen(function* () {
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const told = Effect.fnUntraced(function* (
        policy: Pick<
          ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          "runtimeMode" | "approvalPolicy"
        >,
        hasT3Mcp = true,
      ) {
        const runtimePolicy = { interactionMode: "default" as const, cwd: null, ...policy };
        const turn = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: "native-access",
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy,
          modelSelection,
          hasT3Mcp,
        });
        const thread = CodexAdapterV2.codexThreadRuntimeParams({
          chatId: null,
          mcpSession: hasT3Mcp
            ? {
                threadId: ThreadId.make("thread-access"),
                environmentId: EnvironmentId.make("environment-access"),
                providerSessionId: "mcp-session-access",
                providerInstanceId: ProviderInstanceId.make("codex"),
                endpoint: "http://127.0.0.1:1/mcp",
                authorizationHeader: "Bearer test",
                browserToolsAvailable: false,
              }
            : undefined,
          runtimePolicy,
        });
        return [
          turn.additionalContext?.t3_code_access?.value,
          thread.config.include_permissions_instructions,
        ];
      });
      const line = "Commands have full disk and network access. None needs approval.";
      assert.deepEqual(yield* told({ runtimeMode: "full-access" }), [line, false]);
      // Said again when the mode changes: a thread that is still loaded keeps the last answer.
      assert.deepEqual(yield* told({ runtimeMode: "approval-required" }), [undefined, true]);
      assert.deepEqual(yield* told({ runtimeMode: "auto" }), [undefined, true]);
      assert.deepEqual(yield* told({ runtimeMode: "full-access", approvalPolicy: "on-request" }), [
        undefined,
        true,
      ]);
      // Without SSHCode's context nothing would say it, so Codex's own text stays.
      assert.deepEqual(yield* told({ runtimeMode: "full-access" }, false), [undefined, undefined]);
    }),
  );

  it.effect("preserves explicit Codex turn policy overrides", () =>
    Effect.gen(function* () {
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-override",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: null,
          approvalPolicy: "on-request",
          sandboxPolicy: {
            type: "readOnly",
          },
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
      });

      assert.equal(params.approvalPolicy, "on-request");
      assert.equal(params.sandboxPolicy?.type, "readOnly");
    }),
  );

  it.effect("sends MCP app model context as untrusted Codex context", () =>
    Effect.gen(function* () {
      const policy = { runtimeMode: "full-access", interactionMode: "default", cwd: null } as const;
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const appContext = [{ key: "mcp_app_todos_list_todos_item-1", text: "Filtered to overdue" }];
      const alone = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-app-context",
        codexInput: [{ type: "text", text: "what's on my list?" }],
        runtimePolicy: policy,
        modelSelection,
        appContext,
      });
      assert.deepEqual(alone.additionalContext, {
        "mcp_app_todos_list_todos_item-1": { kind: "untrusted", value: "Filtered to overdue" },
      });
      // Alongside T3's own context, both are kept.
      const withT3 = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-app-context",
        codexInput: [{ type: "text", text: "what's on my list?" }],
        runtimePolicy: policy,
        modelSelection,
        hasT3Mcp: true,
        appContext,
      });
      assert.deepEqual(withT3.additionalContext?.["mcp_app_todos_list_todos_item-1"], {
        kind: "untrusted",
        value: "Filtered to overdue",
      });
      assert.isDefined(withT3.additionalContext?.["t3_code_runtime"]);
      // On a Mac the browser note goes out with or without the T3 MCP server.
      const onMac = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-app-context",
        codexInput: [{ type: "text", text: "is my browser signed in?" }],
        runtimePolicy: policy,
        modelSelection,
        hostBrowser: { name: "Aside", bundleId: "at.studio.AsideBrowser" },
      });
      assert.match(onMac.additionalContext?.["t3_code_browser"]?.value ?? "", /Aside/);
      assert.notProperty(alone.additionalContext, "t3_code_browser");
    }),
  );

  it.effect(
    "uses Codex's own Default mode and adds orchestration context with the T3 MCP server",
    () =>
      Effect.gen(function* () {
        const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: "native-orchestration-instructions",
          codexInput: [{ type: "text", text: "delegate this task" }],
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: null,
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          hasT3Mcp: true,
        });

        assert.equal(params.collaborationMode?.mode, "default");
        assert.notProperty(params.collaborationMode?.settings, "developer_instructions");
        assert.include(
          params.additionalContext?.t3_code_orchestration?.value ?? "",
          "`delegate_task`",
        );
        assert.notProperty(params.additionalContext, "t3_code_tools");
      }),
  );

  it.effect("selects subagent rules in Codex's additional context", () =>
    Effect.gen(function* () {
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "subagent",
        codexInput: [{ type: "text", text: "Do it." }],
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        hasT3Mcp: true,
        isSubagent: true,
      });
      const rules = params.additionalContext?.t3_code_orchestration?.value ?? "";
      assert.include(rules, "You are a subagent");
      assert.notInclude(rules, "The user picked your model to lead");
    }),
  );

  it.effect("omits default-mode collaboration settings without the T3 MCP server", () =>
    Effect.gen(function* () {
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-default-without-t3-mcp",
        codexInput: [{ type: "text", text: "implement this task" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: null,
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        hasT3Mcp: false,
      });

      assert.isUndefined(params.collaborationMode);
    }),
  );

  it.effect("adds T3 plan-mode developer instructions when the T3 MCP server is attached", () =>
    Effect.gen(function* () {
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-plan-with-t3-mcp",
        codexInput: [{ type: "text", text: "plan this task" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "plan",
          cwd: null,
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        hasT3Mcp: true,
      });

      assert.equal(params.collaborationMode?.mode, "plan");
      assert.include(
        params.collaborationMode?.settings.developer_instructions ?? "",
        "request_user_input",
      );
      // The fork's MCP server has no browser or device tools to describe.
      assert.notProperty(params.additionalContext, "t3_code_tools");
    }),
  );

  it.effect("keeps Codex in plan mode without referencing unavailable T3 MCP tools", () =>
    Effect.gen(function* () {
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-plan-without-t3-mcp",
        codexInput: [{ type: "text", text: "plan this task" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "plan",
          cwd: null,
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        hasT3Mcp: false,
      });

      assert.equal(params.collaborationMode?.mode, "plan");
      assert.notProperty(params.collaborationMode?.settings, "developer_instructions");
    }),
  );

  it.effect.each(
    (["plan", "default"] as const).flatMap((interactionMode) =>
      [
        {
          name: "uses the explicit UI effort",
          selected: "high",
          configured: "xhigh",
          expected: "high",
        },
        {
          name: "uses the native config effort when unset",
          selected: undefined,
          configured: "xhigh",
          expected: "xhigh",
        },
        {
          name: "omits effort when native config is null",
          selected: undefined,
          configured: null,
          expected: undefined,
        },
        {
          name: "omits effort when native config is absent",
          selected: undefined,
          configured: undefined,
          expected: undefined,
        },
      ].map((testCase) => [interactionMode, testCase.name, testCase] as const),
    ),
  )("%s mode %s", ([interactionMode, , testCase]) =>
    Effect.gen(function* () {
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-effort",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: { runtimeMode: "full-access", interactionMode, cwd: null },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.1-sol",
          ...(testCase.selected === undefined
            ? {}
            : { options: [{ id: "reasoningEffort", value: testCase.selected }] }),
        },
        hasT3Mcp: true,
        configuredReasoningEffort: testCase.configured,
      });
      assert.equal(params.collaborationMode?.settings.reasoning_effort, testCase.expected);
      assert.equal(params.effort, testCase.selected);
      if (testCase.expected === undefined) {
        assert.notProperty(params.collaborationMode?.settings, "reasoning_effort");
      }
    }),
  );

  it.effect("passes through a newly reported Codex release before manifest publication", () =>
    Effect.gen(function* () {
      const model = "gpt-84.6-astra";
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "fresh-release",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "plan",
          cwd: "/workspace/fresh-release",
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });
      assert.equal(params.model, model);
      assert.equal(params.collaborationMode?.settings.model, model);
      assert.equal(params.effort, "high");
    }),
  );

  it.effect("compiles per-turn Codex model options and cwd from their owning inputs", () =>
    Effect.gen(function* () {
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-model-options",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "plan",
          cwd: "/workspace/model-options",
          reasoningEffort: "low",
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "xhigh" },
            { id: "serviceTier", value: "priority" },
          ],
        },
      });

      assert.equal(params.model, "gpt-5.4");
      assert.equal(params.effort, "xhigh");
      assert.equal(params.serviceTier, "priority");
      assert.equal(params.cwd, "/workspace/model-options");
      assert.equal(params.collaborationMode?.settings.model, "gpt-5.4");
      assert.equal(params.collaborationMode?.settings.reasoning_effort, "xhigh");

      // ChatGPT token sharing rejects service tiers, so managed sessions drop a stale pick.
      const managed = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-model-options",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace/model-options",
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [{ id: "serviceTier", value: "priority" }],
        },
        omitServiceTier: true,
      });
      assert.equal(managed.serviceTier, undefined);
    }),
  );
});

describe("CodexAdapterV2 process spawning", () => {
  it("injects cwd, model, the chat's id and MCP authorization into thread-scoped params", () => {
    const threadId = ThreadId.make("thread-codex-mcp");
    const mcpSession = {
      environmentId: EnvironmentId.make("environment-codex-mcp"),
      threadId,
      providerSessionId: "mcp-session-codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-codex-token",
      browserToolsAvailable: true,
    };

    assert.deepEqual(
      CodexAdapterV2.codexThreadRuntimeParams({
        chatId: threadId,
        mcpSession: {
          ...mcpSession,
          tools: {
            servers: [
              {
                name: "shared",
                transport: {
                  type: "stdio",
                  command: "node",
                  args: ["shared.js"],
                  env: [
                    { name: "SOURCE", value: "pilot", sensitive: false },
                    { name: "T3CODE_THREAD_ID", value: "stale", sensitive: false },
                  ],
                },
              },
              {
                name: "managed",
                transport: { type: "stdio", command: "node", args: [], env: [] },
              },
              {
                name: "switched",
                transport: { type: "http", url: "https://example.com/mcp", headers: [] },
              },
              {
                name: "remote",
                transport: { type: "stdio", command: "node", args: [], env: [] },
              },
            ],
            disabledSkills: [],
            fingerprint: "a",
          },
        },
        stdioMcpServers: CodexAdapterV2.codexStdioMcpServerNames({
          envprobe: { command: "python3", env: { FOO: "bar" } },
          shared: { command: "node" },
          switched: { command: "node" },
          remote: { url: "https://example.com/mcp" },
          "dotted.name": { command: "node" },
        }),
        urlMcpServers: CodexAdapterV2.codexUrlMcpServerNames({
          switched: { command: "node" },
          remote: { url: "https://example.com/mcp" },
        }),
        modelSelection: { model: "gpt-5.4" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace/thread-codex-mcp",
        },
      }),
      {
        cwd: "/workspace/thread-codex-mcp",
        model: "gpt-5.4",
        config: {
          // Codex waits up to 10 s, not 1 s, for MCP servers before the first request (#13437).
          mcp_optional_startup_grace_ms: 10_000,
          include_permissions_instructions: false,
          // Chats of one account share an app-server: each thread's commands name their own chat.
          "shell_environment_policy.set.T3CODE_THREAD_ID": "thread-codex-mcp",
          // Codex starts stdio MCP servers per thread, outside the shell policy.
          "mcp_servers.envprobe.env.T3CODE_THREAD_ID": "thread-codex-mcp",
          "mcp_servers.shared": {
            command: "node",
            args: ["shared.js"],
            env: { SOURCE: "pilot", T3CODE_THREAD_ID: threadId },
          },
          "mcp_servers.managed": {
            command: "node",
            args: [],
            env: { T3CODE_THREAD_ID: threadId },
          },
          // Codex refuses a command and a URL merged under one name, so its own entry stays.
          "mcp_servers.switched.env.T3CODE_THREAD_ID": "thread-codex-mcp",
          "features.mcp_tool_list_changed": true,
          "mcp_servers.t3-code": {
            url: "http://127.0.0.1:43123/mcp",
            tool_timeout_sec: 3_900,
            http_headers: {
              Authorization: "Bearer secret-codex-token",
            },
          },
        },
      },
    );

    try {
      registerAgentBehavior(() => ({ ...DEFAULT_AGENT_BEHAVIOR, subagents: "none" }));
      const noneParams = CodexAdapterV2.codexThreadRuntimeParams({
        chatId: threadId,
        mcpSession,
      });
      assert.equal(noneParams.config["agents.enabled"], false);
    } finally {
      registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
    }
  });

  it("gives browser and screen servers a start limit of their own instead of the chat's id", () => {
    const servers = {
      playwright: {
        command: "npx",
        args: ["-y", "@playwright/mcp@latest"],
        startup_timeout_sec: 60,
      },
      devtools: { command: "C:\\nodejs\\npx.cmd", args: ["chrome-devtools-mcp@latest"] },
      screen: { command: "/Applications/Codex.app/MacOS/SkyComputerUseClient", args: ["mcp"] },
      // One that only gets a browser server's package as an argument is another server.
      gateway: { command: "node", args: ["./gateway.mjs", "--package", "@playwright/mcp@latest"] },
      wrapped: { command: "npx", args: ["-p", "@playwright/mcp", "gateway"] },
    };
    const configFor = (chat: string) =>
      CodexAdapterV2.codexThreadRuntimeParams({
        chatId: ThreadId.make(chat),
        mcpSession: undefined,
        stdioMcpServers: CodexAdapterV2.codexStdioMcpServerNames(servers),
        screenMcpServers: CodexAdapterV2.codexScreenMcpServers(servers),
      }).config;
    const config = configFor("chat-screen-one");
    for (const name of ["gateway", "wrapped"]) {
      assert.equal(config[`mcp_servers.${name}.env.T3CODE_THREAD_ID`], "chat-screen-one");
      assert.notProperty(config, `mcp_servers.${name}.startup_timeout_sec`);
    }
    for (const [name, seconds] of [
      ["playwright", 60],
      ["devtools", 30],
      ["screen", 30],
    ] as const) {
      // The id would hide the tools Codex saved from every other chat.
      assert.notProperty(config, `mcp_servers.${name}.env.T3CODE_THREAD_ID`);
      const limit = Number(config[`mcp_servers.${name}.startup_timeout_sec`]);
      assert.isTrue(limit > seconds && limit < seconds + 1);
      // Codex may share a server between chats with equal settings for it.
      const other = configFor("chat-screen-two")[`mcp_servers.${name}.startup_timeout_sec`];
      assert.notEqual(other, limit);
      assert.equal(configFor("chat-screen-one")[`mcp_servers.${name}.startup_timeout_sec`], limit);
    }
  });

  it.effect("puts command servers behind addresses only where Codex has no rule for them", () =>
    Effect.gen(function* () {
      const environments: Array<NodeJS.ProcessEnv> = [];
      const command = { type: "stdio" as const, command: "node", args: [], env: [] };
      const session: McpProviderSessionConfig = {
        environmentId: EnvironmentId.make("environment-codex-relay"),
        threadId: ThreadId.make("thread-codex-relay"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
        tools: {
          servers: [
            { name: "files", transport: command },
            { name: "same", transport: command },
          ],
          disabledSkills: [],
          fingerprint: "a",
        },
        relayCommands: (given, host) => {
          environments.push(host.environment);
          return Effect.succeed({
            ...given,
            tools: {
              ...given.tools!,
              servers: given.tools!.servers.map(({ name }) => ({
                name,
                transport: { type: "http" as const, url: `http://relay/${name}`, headers: [] },
              })),
            },
          });
        },
      };
      const typesWith = Effect.fnUntraced(function* (requirements: object | null) {
        const relay = yield* CodexAdapterV2.codexCommandRelay(
          (() => Effect.succeed({ requirements })) as never,
          { PATH: "/bin", OPENAI_API_KEY: "key" },
        );
        const relayed = yield* relay(session, "/work", ["same"]);
        return relayed?.tools?.servers.map(({ transport }) => transport.type);
      });
      // Codex refuses a command and a URL merged under one name.
      assert.deepEqual(yield* typesWith(null), ["http", "stdio"]);
      // Codex gives its servers a few variables only.
      assert.deepEqual(environments, [{ PATH: "/bin" }]);
      assert.deepEqual(yield* typesWith({ mcpServers: {} }), ["stdio", "stdio"]);
    }),
  );

  it("adds the CLI launcher path to the Codex shell environment policy", () => {
    const params = CodexAdapterV2.codexThreadRuntimeParams({
      chatId: ThreadId.make("thread-codex-cli-path"),
      cliPath: "/test/t3",
      modelSelection: { model: "fixture-model" },
      mcpSession: undefined,
    });
    assert.equal(params.config["shell_environment_policy.set.T3CODE_CLI_PATH"], "/test/t3");
  });

  it("includes explicitly selected effort in the config used to load and fork Codex threads", () => {
    const params = CodexAdapterV2.codexThreadRuntimeParams({
      chatId: null,
      mcpSession: undefined,
      modelSelection: { model: "gpt-5.4", options: [{ id: "reasoningEffort", value: "high" }] },
    });
    assert.equal(params.config.model_reasoning_effort, "high");
    assert.notProperty(params.config, "features.async_compaction");
    assert.notProperty(params.config, "suppress_unstable_features_warning");
    const on = CodexAdapterV2.codexThreadRuntimeParams({
      chatId: null,
      mcpSession: undefined,
      backgroundCompaction: true,
    });
    assert.equal(on.config["features.async_compaction"], true);
    assert.equal(on.config.suppress_unstable_features_warning, true);
  });

  it.effect("resolves Windows command shims through the shared spawn policy", () =>
    Effect.gen(function* () {
      const command = yield* CodexAdapterV2.makeCodexAppServerSpawnCommand({
        command: "codex",
        args: ["app-server", "argument with spaces"],
        cwd: "C:\\workspace",
        env: { CUSTOM: "1" },
        extendEnv: true,
      });

      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) {
        return;
      }
      assert.equal(
        command.command,
        '^"C:\\npm\\codex.cmd^" ^"app-server^" ^"argument^ with^ spaces^"',
      );
      assert.deepEqual(command.args, []);
      assert.equal(command.options.shell, true);
      assert.equal(command.options.cwd, "C:\\workspace");
      assert.deepEqual(command.options.env, { CUSTOM: "1" });
      assert.equal(command.options.extendEnv, true);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "C:\\Windows\\System32",
        HOST_ONLY: "1",
      }),
      Effect.provideService(SpawnExecutableResolution, (_command, _platform, environment) => {
        assert.equal(environment.HOST_ONLY, "1");
        assert.equal(environment.CUSTOM, "1");
        return "C:\\npm\\codex.cmd";
      }),
    ),
  );

  it.effect("uses direct execution for native executables", () =>
    Effect.gen(function* () {
      const command = yield* CodexAdapterV2.makeCodexAppServerSpawnCommand({
        command: "codex.exe",
        args: ["app-server"],
      });

      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) {
        return;
      }
      assert.equal(command.command, "C:\\bin\\codex.exe");
      assert.deepEqual(command.args, ["app-server"]);
      assert.equal(command.options.shell, false);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(SpawnExecutableResolution, () => "C:\\bin\\codex.exe"),
    ),
  );

  it.effect("launches the app-server with the configured launch arguments", () =>
    Effect.gen(function* () {
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const markers: Array<[string | undefined, string | undefined]> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          spawnedArgs.push(command.args);
          markers.push([
            command.options.env?.T3CODE_THREAD_ID,
            command.options.env?.T3CODE_CODEX_APP_SERVER,
          ]);
        }
        return Effect.fail(
          PlatformError.systemError({ _tag: "NotFound", module: "ChildProcess", method: "spawn" }),
        );
      });
      const factory = yield* CodexAdapterV2.CodexAppServerClientFactory.pipe(
        Effect.provide(CodexAdapterV2.layerAppServerClientFactory),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      );
      const open = (environment: NodeJS.ProcessEnv) =>
        factory
          .open({
            instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
            threadId: ThreadId.make("thread-launch-args"),
            providerSessionId: ProviderSessionId.make("provider-session-launch-args"),
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            }),
            settings: {
              ...DEFAULT_CODEX_SETTINGS,
              launchArgs: " --strict-config -c model_reasoning_summary=detailed ",
            },
            environment,
          })
          .pipe(Effect.scoped, Effect.exit);

      yield* open({});
      yield* open({
        T3CODE_CODEX_LAUNCH_ARGS: " --enable env-feature ",
        T3CODE_THREAD_ID: "launching-chat",
      });
      assert.deepEqual(markers, [
        [undefined, "1"],
        [undefined, "1"],
      ]);

      assert.deepEqual(spawnedArgs, [
        ["app-server", "--strict-config", "-c", "model_reasoning_summary=detailed"],
        ["app-server", "--enable", "env-feature"],
      ]);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("notices that its command leads to another version, also after Undo", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-moved-" });
      const command = path.join(folder, "codex");
      const release = Effect.fnUntraced(function* (name: string) {
        const program = path.join(folder, `codex-${name}`);
        yield* fileSystem.writeFileString(program, "#!/bin/sh\ncat\n", { mode: 0o755 });
        return program;
      });
      const [before, after] = [yield* release("1"), yield* release("2")];
      const pointAt = (program: string) =>
        fileSystem
          .symlink(program, `${command}.next`)
          .pipe(Effect.andThen(fileSystem.rename(`${command}.next`, command)));
      const factory = yield* CodexAdapterV2.CodexAppServerClientFactory;
      const open = factory.open({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        threadId: ThreadId.make("thread-moved"),
        providerSessionId: ProviderSessionId.make("provider-session-moved"),
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        settings: { ...DEFAULT_CODEX_SETTINGS, binaryPath: command },
        environment: {},
      });
      yield* pointAt(before);
      const old = yield* open;
      assert.isFalse(yield* old.programMoved!);
      yield* pointAt(after);
      assert.isTrue(yield* old.programMoved!);
      const current = yield* open;
      assert.isFalse(yield* current.programMoved!);
      yield* pointAt(before);
      assert.isFalse(yield* old.programMoved!);
      assert.isTrue(yield* current.programMoved!);
    }).pipe(
      Effect.scoped,
      Effect.provide(CodexAdapterV2.layerAppServerClientFactory),
      Effect.provideService(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("expands ~ in the configured binary path before spawning", () =>
    Effect.gen(function* () {
      const spawnedCommands: Array<string> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedCommands.push(command.command);
        return Effect.fail(
          PlatformError.systemError({ _tag: "NotFound", module: "ChildProcess", method: "spawn" }),
        );
      });
      const path = yield* Path.Path;
      const adapter = yield* CodexAdapterV2.createCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        displayName: undefined,
        environment: [],
        enabled: true,
        config: { ...DEFAULT_CODEX_SETTINGS, binaryPath: "~/bin/codex" },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            CodexAdapterV2.layerAppServerClientFactory,
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-binary-home-" }),
          ),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      );

      yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-binary-home"),
          providerSessionId: ProviderSessionId.make("provider-session-binary-home"),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        })
        .pipe(Effect.scoped, Effect.exit);

      assert.deepEqual(spawnedCommands, [path.join(NodeOS.homedir(), "bin", "codex")]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );
});

describe("CodexAdapterV2 dynamic tool projection", () => {
  it.effect("keeps a failed Sky MCP call in Computer Use when its error has no metadata", () =>
    Effect.gen(function* () {
      const projection = yield* CodexAdapterV2.projectCodexDynamicToolItem({
        type: "mcpToolCall",
        id: "failed-sky-js",
        server: "node_repl",
        tool: "js",
        status: "failed",
        arguments: {
          title: "Restrict the breakpoint to Git actions",
          code: "await sky.type_text({app:'SSHCode (Nightly)',text:'debug(ga.run)'});",
        },
        result: { content: [{ type: "text", text: "Illegal Unicode escape sequence" }] },
      });
      assert.equal(projection.title, "Restrict the breakpoint to Git actions");
      assert.equal(projection.toolSurface, "computer");
      assert.deepEqual(projection.toolSource, {
        key: "computer-use",
        name: "Computer Use",
        kind: "computer",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["inProgress", "completed", "failed"] as const)(
    "preserves a bare js action's title and computer surface when %s without result metadata",
    (status) =>
      Effect.gen(function* () {
        const projection = yield* CodexAdapterV2.projectCodexDynamicToolItem({
          type: "dynamicToolCall",
          id: "bare-js",
          tool: "js",
          status,
          arguments: { code: "await sky.get_app_state(app);", title: "Read the desktop window" },
          contentItems: [],
          success: status !== "failed",
        });
        assert.equal(projection.title, "Read the desktop window");
        assert.equal(projection.toolSurface, "computer");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["cua_repl", "node_repl"])(
    "uses the %s call title while leaving other MCP titles as tool arguments",
    (server) =>
      Effect.gen(function* () {
        const call = {
          type: "mcpToolCall" as const,
          id: "inspect",
          server,
          tool: "js",
          status: "completed" as const,
          arguments: {
            code: "await game.getAXStateAndScreenshot();",
            title: "Inspect Saga music screen",
          },
          result: { content: [] },
        };
        assert.equal(
          (yield* CodexAdapterV2.projectCodexDynamicToolItem(call)).title,
          "Inspect Saga music screen",
        );
        assert.equal(
          (yield* CodexAdapterV2.projectCodexDynamicToolItem({
            ...call,
            arguments: { title: "  " },
          })).title,
          server === "cua_repl" ? "Computer use" : "Run JavaScript",
        );
        assert.equal(
          (yield* CodexAdapterV2.projectCodexDynamicToolItem({ ...call, server: "github" })).title,
          "js",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["inProgress", "completed", "failed"] as const)(
    "presents ordinary MCP calls when %s",
    (status) =>
      Effect.gen(function* () {
        const projection = yield* CodexAdapterV2.projectCodexDynamicToolItem({
          type: "mcpToolCall",
          id: "weather-call",
          server: "weather",
          tool: "get_weather",
          status,
          arguments: { city: "Berlin" },
        });
        assert.equal(projection.title, "get weather");
        assert.deepEqual(projection.toolSource, {
          key: "mcp:weather",
          name: "weather",
          kind: "integration",
        });
        assert.deepEqual(projection.input, { city: "Berlin" });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses Codex connector names without reading a display title from arguments", () =>
    Effect.gen(function* () {
      const projection = yield* CodexAdapterV2.projectCodexDynamicToolItem({
        type: "mcpToolCall",
        id: "connector-call",
        server: "_apps",
        tool: "connector_get_weather",
        status: "completed",
        arguments: { title: "Argument, not display metadata" },
        appContext: {
          connectorId: "weather-app",
          appName: "Weather",
          actionName: "Check weather",
        },
        result: {
          content: [],
          _meta: { source: { logoUrl: "https://example.com/weather.png" } },
        },
      });
      assert.equal(projection.title, "Check weather");
      assert.equal(projection.toolSource?.name, "Weather");
      assert.deepEqual(projection.toolIcon, {
        _tag: "themed-logo",
        logoUrl: "https://example.com/weather.png",
      });
      assert.deepEqual(projection.toolSource?.icon, projection.toolIcon);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves native browser and app icons alongside MCP tool output", () =>
    Effect.gen(function* () {
      const browser = yield* CodexAdapterV2.projectCodexDynamicToolItem({
        type: "mcpToolCall",
        id: "browser",
        server: "browser",
        tool: "open",
        status: "completed",
        arguments: {},
        result: {
          content: [],
          _meta: {
            "codex/toolSurface": {
              kind: "browserUse",
              browserFamily: "Chrome",
              screenshot: {
                pageUrl: "https://example.com/docs",
                faviconUrl: "https://example.com/icon.png",
              },
            },
          },
        },
      });
      assert.equal(browser.toolSurface, "browser");
      assert.deepEqual(browser.toolIcon, {
        _tag: "website",
        pageUrl: "https://example.com/docs",
        faviconUrl: "https://example.com/icon.png",
      });
      assert.equal(browser.toolSource?.name, "Chrome");
      const app = yield* CodexAdapterV2.projectCodexDynamicToolItem({
        type: "mcpToolCall",
        id: "app",
        server: "computer",
        tool: "click",
        status: "completed",
        arguments: {},
        result: {
          content: [],
          _meta: {
            "codex/toolSurface": {
              kind: "computerUse",
              app: { kind: "appId", appId: "com.apple.finder" },
            },
          },
        },
      });
      assert.deepEqual(app.toolIcon, {
        _tag: "native-app",
        app: { _tag: "app-id", appId: "com.apple.finder" },
      });
      assert.equal(app.toolSource?.name, "Finder");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves MCP arguments and prefers structured output", () =>
    Effect.gen(function* () {
      const projection = yield* CodexAdapterV2.projectCodexDynamicToolItem({
        type: "mcpToolCall",
        id: "call-create-threads",
        server: "t3-code",
        tool: "create_threads",
        status: "completed",
        arguments: {
          threads: [{ title: "Fixture child", prompt: "fixture child prompt" }],
        },
        result: {
          content: [{ type: "text", text: '{"threads":[{"threadId":"thread:mcp:fixture:0"}]}' }],
          structuredContent: {
            threads: [{ threadId: "thread:mcp:fixture:0" }],
          },
        },
      });

      assert.deepEqual(projection, {
        toolName: "t3-code.create_threads",
        input: {
          threads: [{ title: "Fixture child", prompt: "fixture child prompt" }],
        },
        output: {
          threads: [{ threadId: "thread:mcp:fixture:0" }],
        },
        status: "completed",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the picture of a tool that also sends structured data", () =>
    Effect.gen(function* () {
      const picture = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
      const structuredContent = { url: "https://example.com", width: 800 };
      const projection = yield* CodexAdapterV2.projectCodexDynamicToolItem({
        type: "mcpToolCall",
        id: "call-picture",
        server: "t3-code",
        tool: "preview_snapshot",
        status: "completed",
        arguments: { includeImage: true },
        result: {
          content: [{ type: "text", text: JSON.stringify(structuredContent) }, picture],
          structuredContent,
        },
      });

      assert.deepEqual(toolOutputImages(projection.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]);
      assert.deepEqual((projection.output as { structuredContent: unknown }).structuredContent, {
        url: "https://example.com",
        width: 800,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves namespaced dynamic tool output", () =>
    Effect.gen(function* () {
      const projection = yield* CodexAdapterV2.projectCodexDynamicToolItem({
        type: "dynamicToolCall",
        id: "call-dynamic",
        namespace: "workspace",
        tool: "inspect",
        status: "failed",
        arguments: { path: "package.json" },
        contentItems: [{ type: "inputText", text: "inspection failed" }],
        success: false,
      });

      assert.deepEqual(projection, {
        toolName: "workspace.inspect",
        input: { path: "package.json" },
        output: [{ type: "inputText", text: "inspection failed" }],
        status: "failed",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("CodexAdapterV2 native protocol logging", () => {
  it.effect("logs decoded app-server frames once with credentials redacted", () =>
    Effect.gen(function* () {
      const writes: Array<{
        readonly event: unknown;
        readonly threadId: ThreadId | null;
      }> = [];
      const logger: ProviderEventLoggers.EventNdjsonLogger = {
        filePath: "/tmp/events.log",
        write: (event, threadId) =>
          Effect.sync(() => {
            writes.push({ event, threadId });
          }),
        close: () => Effect.void,
      };
      const threadId = ThreadId.make("thread-1");
      const providerSessionId = ProviderSessionId.make("provider-session-1");
      const protocolLogger = CodexAdapterV2.makeCodexAppServerProtocolLogger({
        nativeEventLogger: logger,
        threadId,
        providerSessionId,
      });

      assert.notEqual(protocolLogger, undefined);
      if (protocolLogger === undefined) {
        return;
      }

      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: {
          method: "thread/event",
          params: {
            id: "evt-1",
            http_headers: {
              Authorization: "Bearer secret-codex-token",
              "X-Access-Key": "secret-access-key",
            },
            env: { AWS_ACCESS_KEY_ID: "secret-aws-key" },
            usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
          },
        },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "raw",
        payload:
          '{"method":"thread/event","params":{"http_headers":{"Authorization":"Bearer secret-codex-token"}}}\n',
      });

      assert.equal(writes.length, 1);
      assert.equal(writes[0]?.threadId, threadId);
      assert.deepEqual(writes[0]?.event, {
        provider: "codex",
        protocol: "codex.app-server",
        kind: "protocol",
        providerSessionId,
        event: {
          direction: "incoming",
          stage: "decoded",
          payload: {
            method: "thread/event",
            params: {
              id: "evt-1",
              // A user MCP server's variables are hidden whatever they're called.
              http_headers: { Authorization: "[REDACTED]", "X-Access-Key": "[REDACTED]" },
              env: { AWS_ACCESS_KEY_ID: "[REDACTED]" },
              usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
            },
          },
        },
      });
    }),
  );

  it.effect("routes shared app-server diagnostics to their owning chat", () =>
    Effect.gen(function* () {
      const writes: Array<ThreadId | null> = [];
      const owner = ThreadId.make("chat-two");
      const logger = CodexAdapterV2.makeCodexAppServerProtocolLogger({
        threadId: ThreadId.make("chat-one"),
        resolveLogThreadId: (nativeId) => (nativeId === "native-two" ? owner : null),
        providerSessionId: ProviderSessionId.make("shared"),
        nativeEventLogger: {
          filePath: "/fixture/log",
          write: (_, id) =>
            Effect.sync(() => {
              writes.push(id);
            }),
          close: () => Effect.void,
        },
      })!;
      for (const params of [{ threadId: "native-two" }, { threadId: "unbound" }, {}]) {
        yield* logger({
          direction: "incoming",
          stage: "decoded",
          payload: { method: "error", params },
        });
      }
      assert.deepEqual(writes, [owner, null, null]);
    }),
  );

  it.effect("filters streaming frames before redaction without losing decode failures", () =>
    Effect.gen(function* () {
      const writes: Array<unknown> = [];
      const protocolLogger = CodexAdapterV2.makeCodexAppServerProtocolLogger({
        nativeEventLogger: {
          filePath: "/tmp/events.log",
          write: (event) =>
            Effect.sync(() => {
              writes.push(event);
            }),
          close: () => Effect.void,
        },
        threadId: ThreadId.make("thread-1"),
        providerSessionId: ProviderSessionId.make("provider-session-1"),
      });
      assert.exists(protocolLogger);
      if (protocolLogger === undefined) return;

      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: {
          method: "item/agentMessage/delta",
          get params() {
            throw new Error("delta must not be copied");
          },
        },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "raw",
        get payload() {
          throw new Error("raw frame must not be parsed");
        },
      });
      yield* protocolLogger({
        direction: "incoming",
        stage: "decode_failed",
        payload: { operation: "decode", method: "turn/completed", issueCount: 1 },
      });

      assert.equal(writes.length, 1);
      assert.nestedPropertyVal(writes[0], "event.stage", "decode_failed");
      assert.nestedPropertyVal(writes[0], "event.payload.method", "turn/completed");
    }),
  );

  it.effect("retains redacted failures when large payloads are summarized", () =>
    Effect.gen(function* () {
      const writes: Array<unknown> = [];
      const protocolLogger = CodexAdapterV2.makeCodexAppServerProtocolLogger({
        nativeEventLogger: {
          filePath: "/tmp/events.log",
          write: (event) =>
            Effect.sync(() => {
              writes.push(event);
            }),
          close: () => Effect.void,
        },
        threadId: ThreadId.make("thread-1"),
        providerSessionId: ProviderSessionId.make("provider-session-1"),
      });
      assert.exists(protocolLogger);
      if (protocolLogger === undefined) return;

      yield* protocolLogger({
        direction: "incoming",
        stage: "decoded",
        payload: {
          method: "error",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            error: {
              code: "unauthorized",
              message: '{"message":"Unauthorized","Authorization":"Bearer secret-token"}',
            },
            history: "x".repeat(128 * 1_024),
          },
        },
      });

      const serialized = encodeUnknownJson(writes);
      assert.equal(writes.length, 1);
      assert.isBelow(serialized.length, 2_048);
      assert.notInclude(serialized, "secret-token");
      assert.include(serialized, "[REDACTED]");
      assert.nestedPropertyVal(writes[0], "event.payload.params.error.code", "unauthorized");
      assert.nestedPropertyVal(writes[0], "event.payload.params.turnId", "native-turn");
    }),
  );
});

describe("CodexAdapterV2 rollback mapping", () => {
  it.effect("derives native rollback count from durable provider turns", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const providerThreadId = ProviderThreadId.make("provider-thread-codex-rollback");
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: ProviderSessionId.make("provider-session-codex-rollback"),
        appThreadId: ThreadId.make("thread-codex-rollback"),
        ownerNodeId: null,
        nativeThreadRef: {
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeId: "native-thread-codex-rollback",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 3,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const providerTurn = (
        id: string,
        ordinal: number,
        status: OrchestrationV2ProviderTurn["status"],
      ): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(id),
        providerThreadId,
        nodeId: NodeId.make(`node-${id}`),
        runAttemptId: RunAttemptId.make(`run-attempt-${id}`),
        nativeTurnRef: {
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeId: `native-${id}`,
          strength: "strong",
        },
        ordinal,
        status,
        startedAt: now,
        completedAt: status === "running" || status === "pending" ? null : now,
      });
      const firstTurn = providerTurn("provider-turn-first", 1, "completed");
      const secondTurn = providerTurn("provider-turn-second", 2, "completed");
      const runningTurn = providerTurn("provider-turn-running", 3, "running");
      const interruptedTurn = providerTurn("provider-turn-interrupted", 4, "interrupted");
      // `/goal` control turns never reached Codex, so revert must not count them.
      const goalCommandTurn = {
        ...providerTurn("provider-turn-goal-command", 5, "completed"),
        nativeTurnRef: null,
      };

      const removed = yield* CodexAdapterV2.resolveCodexRollbackTurns({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-first"),
          appRunOrdinal: 1,
          providerTurn: firstTurn,
        },
        providerThreadTurns: [goalCommandTurn, interruptedTurn, runningTurn, secondTurn, firstTurn],
      });

      assert.deepEqual(
        removed.map((turn) => turn.id),
        [secondTurn.id, interruptedTurn.id],
      );
    }),
  );
});

describe("CodexAdapterV2 fork boundary", () => {
  const providerThreadId = ProviderThreadId.make("provider-thread-codex-fork-boundary");
  const makeProviderThread = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
    id: providerThreadId,
    driver: CodexAdapterV2.CODEX_DRIVER_KIND,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: ProviderSessionId.make("provider-session-codex-fork-boundary"),
    appThreadId: ThreadId.make("thread-codex-fork-boundary"),
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CodexAdapterV2.CODEX_DRIVER_KIND,
      nativeId: "native-thread-codex-fork-boundary",
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  });
  const makeProviderTurn = (
    id: string,
    ordinal: number,
    nativeId: string | null,
    now: DateTime.Utc,
  ): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(id),
    providerThreadId,
    nodeId: NodeId.make(`node-${id}`),
    runAttemptId: RunAttemptId.make(`run-attempt-${id}`),
    nativeTurnRef:
      nativeId === null
        ? { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId: null, strength: "none" }
        : { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId, strength: "strong" },
    ordinal,
    status: "completed",
    startedAt: now,
    completedAt: now,
  });

  it.effect("resolves the selected provider turn to an inclusive native fork boundary", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn = makeProviderTurn("provider-turn-first", 1, "native-turn-first", now);
      const secondTurn = makeProviderTurn("provider-turn-second", 2, "native-turn-second", now);

      const boundary = yield* CodexAdapterV2.resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        sourceProviderTurns: [firstTurn, secondTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, {
        lastTurnId: "native-turn-first",
        rollbackTurnCount: 0,
      });
    }),
  );

  it.effect("resolves the latest source turn to a native fork boundary without rollback", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn = makeProviderTurn("provider-turn-first", 1, "native-turn-first", now);
      const secondTurn = makeProviderTurn("provider-turn-second", 2, "native-turn-second", now);

      const boundary = yield* CodexAdapterV2.resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        sourceProviderTurns: [firstTurn, secondTurn],
        providerTurnId: secondTurn.id,
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, {
        lastTurnId: "native-turn-second",
        rollbackTurnCount: 0,
      });
    }),
  );

  it.effect("keeps the rollback-count fallback when the boundary turn lacks a native id", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn = makeProviderTurn("provider-turn-first", 1, null, now);
      const secondTurn = makeProviderTurn("provider-turn-second", 2, "native-turn-second", now);

      const boundary = yield* CodexAdapterV2.resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        sourceProviderTurns: [firstTurn, secondTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, { lastTurnId: undefined, rollbackTurnCount: 1 });
    }),
  );

  it.effect("keeps the rollback-count fallback when the boundary turn has no native ref", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn: OrchestrationV2ProviderTurn = {
        ...makeProviderTurn("provider-turn-first", 1, "native-turn-first", now),
        nativeTurnRef: null,
      };
      const secondTurn = makeProviderTurn("provider-turn-second", 2, "native-turn-second", now);

      const boundary = yield* CodexAdapterV2.resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        sourceProviderTurns: [firstTurn, secondTurn],
        providerTurnId: firstTurn.id,
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, { lastTurnId: undefined, rollbackTurnCount: 1 });
    }),
  );

  it.effect("forks at head without a boundary when no provider turn is selected", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;

      const boundary = yield* CodexAdapterV2.resolveCodexForkBoundary({
        sourceProviderThread: makeProviderThread(now),
        targetThreadId: ThreadId.make("thread-codex-fork-target"),
      });

      assert.deepEqual(boundary, { lastTurnId: undefined, rollbackTurnCount: 0 });
    }),
  );

  it.effect("fails with a typed error when the selected source turn is missing", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const firstTurn = makeProviderTurn("provider-turn-first", 1, "native-turn-first", now);

      const error = yield* Effect.flip(
        CodexAdapterV2.resolveCodexForkBoundary({
          sourceProviderThread: makeProviderThread(now),
          sourceProviderTurns: [firstTurn],
          providerTurnId: ProviderTurnId.make("provider-turn-missing"),
          targetThreadId: ThreadId.make("thread-codex-fork-target"),
        }),
      );

      assert.instanceOf(error, ProviderAdapter.ProviderAdapterForkThreadError);
      assert.include(String(error.cause), "provider-turn-missing");
    }),
  );
});

describe("CodexAdapterV2 skill mentions", () => {
  it("sends currency-sigil skill mentions as the $ mention Codex parses", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["€review do it", "$review do it"],
      ["£ship", "$ship"],
      ["please ¥review this diff", "please $review this diff"],
      ["first line\n₹ship it", "first line\n$ship it"],
      ["𑿝review then €2spec", "$review then $2spec"],
      ["$review", "$review"],
      ["costs €20", "costs €20"],
      ["€5k", "€5k"],
      ["budget €100M or €1e6", "budget €100M or €1e6"],
      ["5€review", "5€review"],
    ];
    for (const [text, expected] of cases) {
      assert.equal(CodexAdapterV2.codexSkillMentionText(text), expected, text);
    }
  });
});

describe("CodexAdapterV2 background command detail", () => {
  it("summarizes command, exit code, and output tail", () => {
    assert.equal(
      CodexAdapterV2.codexBackgroundCommandDetail({
        command: "sleep 20 && echo CODEX_BG_WAKE_DONE",
        exitCode: 0,
        aggregatedOutput: "CODEX_BG_WAKE_DONE\n",
      }),
      "Background command completed (exit 0): sleep 20 && echo CODEX_BG_WAKE_DONE\n\n" +
        "Output tail:\nCODEX_BG_WAKE_DONE",
    );
  });

  it("omits the output section and exit code when absent", () => {
    assert.equal(
      CodexAdapterV2.codexBackgroundCommandDetail({
        command: "sleep 20",
        exitCode: null,
        aggregatedOutput: null,
      }),
      "Background command completed: sleep 20",
    );
  });

  it("keeps a background wake well-formed when its command and output cuts split emoji", () => {
    const detail = CodexAdapterV2.codexBackgroundCommandDetail({
      command: `${"a".repeat(199)}😀x`,
      aggregatedOutput: `x😀${"z".repeat(999)}`,
    });
    assert.isTrue(detail.isWellFormed());
    assert.include(detail, `${"a".repeat(199)}...`);
    assert.include(detail, `...${"z".repeat(999)}`);
  });

  it("truncates long commands and keeps only the output tail", () => {
    const detail = CodexAdapterV2.codexBackgroundCommandDetail({
      command: "x".repeat(300),
      exitCode: 1,
      aggregatedOutput: `${"y".repeat(2000)}TAIL`,
    });
    assert.include(detail, `(exit 1): ${"x".repeat(200)}...`);
    assert.include(detail, "Output tail:\n...");
    assert.include(detail, "TAIL");
    assert.notInclude(detail, "y".repeat(1001));
  });
});

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

function makeCodexTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: "Codex continuation test",
    providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeCodexTestTurnInput(input: {
  readonly isSubagent?: boolean;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  return {
    appThread: {
      ...makeCodexTestAppThread(input),
      lineage: {
        parentThreadId: null,
        relationshipToParent: input.isSubagent ? "subagent" : null,
        rootThreadId: input.threadId,
      },
    },
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: [],
    },
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  };
}

function makeCodexReplayTurn(input: {
  readonly id: string;
  readonly status: "inProgress" | "completed" | "interrupted" | "failed";
}): Record<string, unknown> {
  const terminal =
    input.status === "completed" || input.status === "interrupted" || input.status === "failed";
  return {
    id: input.id,
    items: [],
    itemsView: "notLoaded",
    status: input.status,
    error: null,
    startedAt: 1782622440,
    completedAt: terminal ? 1782622450 : null,
    durationMs: null,
  };
}

const answerFrames = (
  ids: { readonly threadId: string; readonly turnId: string },
  id: string,
  frames: ReadonlyArray<
    readonly ["item/started" | "item/agentMessage/delta" | "item/completed", string]
  >,
): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> =>
  frames.map(([method, text]) => ({
    type: "emit_inbound",
    label: `${method}/${id}`,
    frame: {
      method,
      params: {
        ...ids,
        ...(method === "item/agentMessage/delta"
          ? { itemId: id, delta: text }
          : {
              item: {
                type: "agentMessage",
                id,
                text,
                phase: "final_answer",
                memoryCitation: null,
              },
              [method === "item/started" ? "startedAtMs" : "completedAtMs"]: 1782622440500,
            }),
      },
    },
  }));

function codexReplayPreamble(input: {
  readonly codexVersion?: string;
  readonly backgroundCompaction?: boolean;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly prompt: string;
  /** Text the adapter should send, when it differs from what the user typed. */
  readonly sentPrompt?: string;
  readonly turnPolicy?: Pick<
    CodexSchema.V2TurnStartParams,
    "approvalPolicy" | "sandboxPolicy" | "effort" | "serviceTier"
  > & { readonly collaborationMode?: CodexSchema.ClientRequest__CollaborationMode };
}): Array<CodexReplay.CodexAppServerReplayEntry> {
  return [
    {
      type: "expect_outbound",
      label: "initialize",
      frame: {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "SSHCode", title: "SSHCode", version: packageJson.version },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ["turn/diff/updated"],
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "initialize",
      frame: {
        id: 1,
        result: {
          userAgent: `SSHCode/${input.codexVersion ?? "0.156.1"} (Mac OS 26.0.0; arm64)`,
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        },
      },
    },
    { type: "expect_outbound", label: "initialized", frame: { method: "initialized" } },
    {
      type: "expect_outbound",
      label: "thread/start",
      frame: {
        id: 2,
        method: "thread/start",
        params: {
          config: input.backgroundCompaction
            ? {
                ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                "features.async_compaction": true,
                suppress_unstable_features_warning: true,
              }
            : CodexAdapterV2.CODEX_THREAD_CONFIG,
        },
      },
    },
    {
      type: "emit_inbound",
      label: "thread/start",
      frame: {
        id: 2,
        result: {
          thread: {
            id: input.nativeThreadId,
            sessionId: input.nativeThreadId,
            forkedFromId: null,
            preview: "",
            ephemeral: false,
            modelProvider: "openai",
            createdAt: 1782622440,
            updatedAt: 1782622440,
            status: { type: "idle" },
            path: `/tmp/${input.nativeThreadId}.jsonl`,
            cwd: "/workspace",
            cliVersion: "0.144.0",
            source: "vscode",
            threadSource: null,
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
          },
          model: "gpt-5.4",
          modelProvider: "openai",
          serviceTier: null,
          cwd: "/workspace",
          instructionSources: [],
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          reasoningEffort: "medium",
        },
      },
    },
    {
      type: "expect_outbound",
      label: "turn/start",
      frame: {
        id: 3,
        method: "turn/start",
        params: {
          threadId: input.nativeThreadId,
          input: [{ type: "text", text: input.sentPrompt ?? input.prompt }],
          cwd: "/workspace",
          model: "gpt-5.4",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
          ...input.turnPolicy,
        },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/start",
      frame: {
        id: 3,
        result: { turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }) },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/started",
      frame: {
        method: "turn/started",
        params: {
          threadId: input.nativeThreadId,
          turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }),
        },
      },
    },
  ];
}

function makeCodexReplayTranscript(input: {
  readonly scenario: string;
  readonly entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;
}): CodexReplay.CodexAppServerReplayTranscript {
  return {
    provider: "codex",
    protocol: "codex.app-server",
    version: "0.144.0",
    scenario: input.scenario,
    entries: input.entries,
  };
}

const isStdioServerRead = (frame: Record<string, unknown>) =>
  frame.method === "config/read" &&
  Predicate.isObject(frame.params) &&
  frame.params.includeLayers === false;

/**
 * A thread start, resume or fork follows the config read that lists the stdio MCP servers,
 * unless the transcript reads it itself, the request resends one Codex rejected, or it is a
 * side conversation's fork. Inserts those exchanges and shifts later client ids.
 */
function withStdioServerReads(
  transcript: CodexReplay.CodexAppServerReplayTranscript,
): CodexReplay.CodexAppServerReplayTranscript {
  return { ...transcript, entries: withConfigReadBeforeThreadRequests(transcript.entries) };
}

function withConfigReadBeforeThreadRequests(
  entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
): Array<CodexReplay.CodexAppServerReplayEntry> {
  const result: Array<CodexReplay.CodexAppServerReplayEntry> = [];
  let offset = 0;
  let clientIds = new Map<number, number>();
  let transcriptReads = 0;
  let previous: { readonly method: unknown; readonly id: number } | undefined;
  let failedMethod: unknown;
  for (const entry of entries) {
    const frame = entry.type === "runtime_exit" ? undefined : entry.frame;
    if (!Predicate.isObject(frame) || typeof frame.id !== "number") {
      result.push(entry);
      continue;
    }
    if (entry.type === "expect_outbound" && typeof frame.method === "string") {
      if (frame.method === "initialize") {
        offset = 0;
        clientIds = new Map();
        transcriptReads = 0;
      }
      const params = Predicate.isObject(frame.params) ? frame.params : {};
      const isThreadRequest =
        (frame.method === "thread/start" ||
          frame.method === "thread/resume" ||
          frame.method === "thread/fork") &&
        params.ephemeral !== true;
      if (isStdioServerRead(frame)) transcriptReads += 1;
      else if (isThreadRequest && transcriptReads > 0) transcriptReads -= 1;
      else if (
        isThreadRequest &&
        failedMethod !== frame.method &&
        previous?.method !== "thread/unarchive" &&
        // A copy of a held session reuses the settings of the resume it stands in for.
        !(frame.method === "thread/fork" && failedMethod === "thread/resume")
      ) {
        const id = frame.id + offset;
        result.push(
          {
            type: "expect_outbound",
            label: "config/read",
            frame: { id, method: "config/read", params: { includeLayers: false } },
          },
          {
            type: "emit_inbound",
            label: "config/read",
            frame: { id, result: { config: {}, origins: {} } },
          },
        );
        offset += 1;
      }
      previous = { method: frame.method, id: frame.id };
      failedMethod = undefined;
      clientIds.set(frame.id, frame.id + offset);
      result.push(withReplayRequestId(entry, frame.id + offset));
      continue;
    }
    if (entry.type === "emit_inbound" && frame.id === previous?.id && "error" in frame) {
      failedMethod = previous.method;
    }
    const mapped = clientIds.get(frame.id);
    result.push(
      entry.type === "emit_inbound" && frame.method === undefined && mapped !== undefined
        ? withReplayRequestId(entry, mapped)
        : entry,
    );
  }
  return result;
}

function withReplayRequestId(
  entry: CodexReplay.CodexAppServerReplayEntry,
  id: number,
): CodexReplay.CodexAppServerReplayEntry {
  return entry.type !== "runtime_exit" && Predicate.isObject(entry.frame)
    ? { ...entry, frame: { ...entry.frame, id } }
    : entry;
}

function withReplayNativeConfig(transcript: CodexReplay.CodexAppServerReplayTranscript) {
  const index = transcript.entries.findIndex(
    (entry) =>
      entry.type === "expect_outbound" &&
      Predicate.isObject(entry.frame) &&
      entry.frame.method === "turn/start",
  );
  if (index < 0) return transcript;
  const entry = transcript.entries[index];
  if (
    entry?.type !== "expect_outbound" ||
    !Predicate.isObject(entry.frame) ||
    typeof entry.frame.id !== "number"
  )
    return transcript;
  const id = entry.frame.id;
  return {
    ...transcript,
    entries: [
      ...transcript.entries.slice(0, index),
      {
        type: "expect_outbound" as const,
        label: "native config",
        frame: { id, method: "config/read", params: { cwd: "/workspace" } },
      },
      {
        type: "emit_inbound" as const,
        label: "native config",
        frame: { id, result: { config: {}, origins: {} } },
      },
      ...transcript.entries
        .slice(index)
        .map((item) =>
          item.type !== "runtime_exit" &&
          Predicate.isObject(item.frame) &&
          typeof item.frame.id === "number" &&
          item.frame.id >= id
            ? withReplayRequestId(item, item.frame.id + 1)
            : item,
        ),
    ],
  };
}

describe("CodexAdapterV2 session initialize", () => {
  const openReplaySession = (
    transcript: CodexReplay.CodexAppServerReplayTranscript,
    beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
    hooksToReview?: (cwd: string) => Effect.Effect<string | null>,
  ) =>
    Effect.gen(function* () {
      const driver = yield* CodexReplay.makeReplayDriver(
        withStdioServerReads(transcript),
        beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
      );
      const chatConfigs: unknown[] = [];
      let processTmpDir: string | undefined;
      let initializeRequests = 0;
      const requests = new Map<string, number>();
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: {
          open: (openInput) =>
            Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  processTmpDir = openInput.environment.TMPDIR;
                }),
              ),
              Effect.flatMap((context) =>
                Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context)),
              ),
              Effect.map(
                (client) =>
                  ({
                    ...client,
                    ...(hooksToReview === undefined ? {} : { hooksToReview }),
                    request: (method, params) =>
                      Effect.sync(() => {
                        if (method === "initialize") initializeRequests++;
                        if (method === "thread/start") chatConfigs.push(params);
                        requests.set(method, (requests.get(method) ?? 0) + 1);
                      }).pipe(Effect.andThen(client.request(method, params))),
                  }) satisfies CodexClient.CodexAppServerClient["Service"],
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterOpenSessionError({
                    driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                    providerSessionId: openInput.providerSessionId,
                    cause,
                  }),
              ),
            ),
        },
        crypto: yield* Crypto.Crypto,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* makeReplayServerConfig(transcript.scenario).pipe(Effect.orDie),
      });
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make(`thread-${transcript.scenario}`),
        providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      return {
        runtime,
        ensureThread: (threadId: string) =>
          runtime.ensureThread({
            threadId: ThreadId.make(threadId),
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          }),
        chatConfigs,
        processTmpDir,
        initializeRequests: () => initializeRequests,
        requestCount: (method: string) => requests.get(method) ?? 0,
      };
    });

  const replayPreamble = (nativeThreadId: string) =>
    codexReplayPreamble({ nativeThreadId, nativeTurnId: "unused", prompt: "unused" });

  it.effect.each(["initialize", "thread/start"] as const)(
    "retires a session when %s does not answer",
    (stalled) =>
      Effect.gen(function* () {
        const awaiting = yield* Deferred.make<void>();
        const neverReply = yield* Deferred.make<void>();
        const session = yield* openReplaySession(
          makeCodexReplayTranscript({
            scenario: `stalled-${stalled.replaceAll("/", "-")}`,
            entries: replayPreamble("stalled").slice(0, 5),
          }),
          (entry) =>
            entry.label === stalled
              ? Deferred.succeed(awaiting, undefined).pipe(
                  Effect.andThen(Deferred.await(neverReply)),
                )
              : Effect.void,
        );
        const events = yield* session.runtime.events.pipe(
          Stream.runDrain,
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        );
        const ensure = yield* session
          .ensureThread("stalled")
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(awaiting);
        yield* TestClock.adjust("2 minutes");
        const outcome = yield* Fiber.join(ensure);
        const eventOutcome = yield* Fiber.join(events);
        assert.isTrue(Exit.isFailure(outcome));
        assert.isTrue(Exit.isFailure(eventOutcome));
        assert.equal(session.requestCount(stalled), 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("retires a session when turn/start does not answer", () =>
    Effect.gen(function* () {
      const awaiting = yield* Deferred.make<void>();
      const neverReply = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "stalled-turn-start",
          entries: codexReplayPreamble({
            nativeThreadId: "stalled-turn",
            nativeTurnId: "turn",
            prompt: "work",
          }),
        }),
        (entry) =>
          entry.label === "turn/start"
            ? Deferred.succeed(awaiting, undefined).pipe(Effect.andThen(Deferred.await(neverReply)))
            : Effect.void,
      );
      const events = yield* session.runtime.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
      const threadId = ThreadId.make("thread-stalled-turn");
      const providerThread = yield* session.ensureThread(threadId);
      const start = yield* session.runtime
        .startTurn(
          makeCodexTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("stalled"),
            text: "work",
          }),
        )
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(awaiting);
      yield* TestClock.adjust("2 minutes");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(start)));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(events)));
      assert.equal(session.requestCount("turn/start"), 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("fails every waiter behind a hung initialize without re-sending it", () =>
    Effect.gen(function* () {
      const awaiting = yield* Deferred.make<void>();
      const neverReply = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "stalled-initialize-waiters",
          entries: replayPreamble("stalled").slice(0, 5),
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(awaiting, undefined).pipe(Effect.andThen(Deferred.await(neverReply)))
            : Effect.void,
      );
      const events = yield* session.runtime.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
      const first = yield* session
        .ensureThread("stalled-first")
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      const second = yield* session
        .ensureThread("stalled-second")
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(awaiting);
      yield* TestClock.adjust("30 seconds");
      for (const outcome of [yield* Fiber.join(first), yield* Fiber.join(second)]) {
        assert.isTrue(Exit.isFailure(outcome));
        if (Exit.isFailure(outcome)) {
          assert.include(Cause.pretty(outcome.cause), "CodexAppServerUnresponsiveError");
        }
      }
      assert.isTrue(Exit.isFailure(yield* Fiber.join(events)));
      assert.equal(session.initializeRequests(), 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect.each(["thread/compact/start", "turn/steer"] as const)(
    "retires a session when the control request %s does not answer without replaying it",
    (method) =>
      Effect.gen(function* () {
        const nativeThreadId = "stalled-control-thread";
        const nativeTurnId = "stalled-control-turn";
        const awaiting = yield* Deferred.make<void>();
        const neverReply = yield* Deferred.make<void>();
        const isSteer = method === "turn/steer";
        const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
        const requestId = isSteer ? 4 : 3;
        const session = yield* openReplaySession(
          makeCodexReplayTranscript({
            scenario: `stalled-control-${isSteer ? "steer" : "compact"}`,
            entries: [
              ...(isSteer ? preamble : preamble.slice(0, 5)),
              {
                type: "expect_outbound",
                label: method,
                frame: {
                  id: requestId,
                  method,
                  params: isSteer
                    ? {
                        threadId: nativeThreadId,
                        clientUserMessageId: "message-stalled-control",
                        expectedTurnId: nativeTurnId,
                        input: [{ type: "text", text: "follow up" }],
                      }
                    : { threadId: nativeThreadId },
                },
              },
              {
                type: "emit_inbound",
                label: method,
                frame: { id: requestId, result: isSteer ? { turnId: nativeTurnId } : {} },
              },
            ],
          }),
          (entry) =>
            entry.label === method
              ? Deferred.succeed(awaiting, undefined).pipe(
                  Effect.andThen(Deferred.await(neverReply)),
                )
              : Effect.void,
        );
        const eventStream = yield* session.runtime.events.pipe(
          Stream.runDrain,
          Effect.exit,
          Effect.forkScoped,
        );
        const threadId = ThreadId.make("thread-stalled-control");
        const providerThread = yield* session.ensureThread(threadId);
        const turn = makeCodexTestTurnInput({
          threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("stalled-control"),
          text: "work",
        });
        if (isSteer) yield* session.runtime.startTurn(turn);
        const operation = yield* (
          isSteer
            ? session.runtime.steerTurn({
                threadId,
                runId: turn.runId,
                providerThread,
                providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
                  driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                  nativeTurnId,
                }),
                message: { ...turn.message, text: "follow up" },
              })
            : session.runtime.compactThread!(turn)
        ).pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(awaiting);
        yield* TestClock.adjust("2 minutes");
        assert.isDefined(operation.pollUnsafe(), "the control operation must have a deadline");
        const outcome = yield* Fiber.join(operation);
        assert.isTrue(Exit.isFailure(outcome));
        if (Exit.isFailure(outcome)) {
          assert.include(Cause.pretty(outcome.cause), "CodexAppServerUnresponsiveError");
        }
        assert.isTrue(Exit.isFailure(yield* Fiber.join(eventStream)));
        assert.equal(session.requestCount(method), 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each(["resume", "fork", "undo", "/goal", "history"] as const)(
    "does not wait forever for a Codex that hangs on: %s",
    (operation) =>
      Effect.gen(function* () {
        const nativeThreadId = "hung-thread";
        // The first request each one sends, before the one it is named after.
        const [method, params] = {
          resume: ["config/read", { includeLayers: false }],
          fork: ["config/read", { includeLayers: false }],
          undo: ["thread/read", { threadId: nativeThreadId, includeTurns: false }],
          "/goal": ["thread/goal/get", { threadId: nativeThreadId }],
          history: [
            "thread/inject_items",
            {
              threadId: nativeThreadId,
              items: [
                {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "Hello" }],
                },
              ],
            },
          ],
        }[operation] as [string, object];
        const session = yield* openReplaySession(
          makeCodexReplayTranscript({
            scenario: `hung-${operation.replace("/", "")}`,
            entries: [
              ...replayPreamble(nativeThreadId).slice(0, 5),
              { type: "expect_outbound", label: method, frame: { id: 3, method, params } },
            ],
          }),
        );
        yield* session.runtime.events.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
        const threadId = ThreadId.make("thread-hung");
        const providerThread = yield* session.ensureThread(threadId);
        const now = yield* DateTime.now;
        const providerTurn = (ordinal: number): OrchestrationV2ProviderTurn => ({
          id: ProviderTurnId.make(`provider-turn-hung-${ordinal}`),
          providerThreadId: providerThread.id,
          nodeId: NodeId.make(`node-hung-${ordinal}`),
          runAttemptId: null,
          nativeTurnRef: {
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeId: `turn-${ordinal}`,
            strength: "strong",
          },
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
        });
        const operations = {
          resume: () => session.runtime.resumeThread({ threadId, providerThread }),
          fork: () =>
            session.runtime.forkThread({
              sourceProviderThread: providerThread,
              targetThreadId: ThreadId.make("thread-hung-fork"),
            }),
          undo: () =>
            session.runtime.rollbackThread({
              providerThread,
              providerThreadTurns: [providerTurn(1), providerTurn(2)],
              target: {
                type: "provider_turn",
                checkpointId: CheckpointId.make("checkpoint-hung"),
                appRunOrdinal: 1,
                providerTurn: providerTurn(1),
              },
            }),
          "/goal": () =>
            session.runtime.startTurn(
              makeCodexTestTurnInput({
                threadId,
                providerThread,
                now,
                attemptId: RunAttemptId.make("hung-goal"),
                text: "/goal",
              }),
            ),
          history: () =>
            session.runtime.injectHistory!({ providerThread, messages: [], context: "Hello" }),
        };
        const pending = yield* operations[operation]().pipe(
          Effect.exit,
          Effect.forkScoped({ startImmediately: true }),
        );
        for (let step = 0; step < 100; step++) yield* Effect.yieldNow;
        yield* TestClock.adjust("2 minutes");
        const outcome = pending.pollUnsafe();
        assert.isDefined(outcome, "the request must have a deadline");
        const exit = yield* Fiber.join(pending);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.include(Cause.pretty(exit.cause), "CodexAppServerUnresponsiveError");
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("fails the session event stream when its app-server exits", () =>
    Effect.gen(function* () {
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "exited-session",
          entries: [
            ...replayPreamble("exited").slice(0, 5),
            { type: "runtime_exit", status: "success" },
          ],
        }),
      );
      const events = yield* session.runtime.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* session.ensureThread("exited").pipe(Effect.exit);
      const eventExit = yield* Fiber.join(events);
      assert.isTrue(Exit.isFailure(eventExit));
      if (Exit.isFailure(eventExit)) {
        const error = Cause.squash(eventExit.cause);
        assert.isTrue(isAdapterEventStreamError(error));
        if (isAdapterEventStreamError(error)) {
          assert.instanceOf(error.cause, CodexError.CodexAppServerProcessExitedError);
        }
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("keeps and closes a half-written answer when its app-server exits", () =>
    Effect.gen(function* () {
      const ids = { threadId: "exited-mid-answer", turnId: "exited-mid-answer-turn" };
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "exited-mid-answer",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: ids.threadId,
              nativeTurnId: ids.turnId,
              prompt: "work",
            }),
            ...answerFrames(ids, "half", [
              ["item/started", ""],
              ["item/agentMessage/delta", "Half an answer"],
            ]),
            { type: "runtime_exit", status: "error" },
          ],
        }),
      );
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const ended = yield* session.runtime.events.pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event))),
        Effect.exit,
        Effect.forkScoped,
      );
      const threadId = ThreadId.make("thread-exited-mid-answer");
      yield* session.runtime
        .startTurn(
          makeCodexTestTurnInput({
            threadId,
            providerThread: yield* session.ensureThread(threadId),
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("exited-mid-answer"),
            text: "work",
          }),
        )
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(ended)));
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [[event.turnItem.text, event.turnItem.status, event.turnItem.streaming]]
            : event.type === "message.updated" && event.message.role === "assistant"
              ? [[event.message.text]]
              : [],
        ),
        [["Half an answer"], ["Half an answer", "interrupted", false]],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect(
    "discards a superseded draft when the app-server exits after its replacement completes",
    () =>
      Effect.gen(function* () {
        const ids = { threadId: "exited-after-retry", turnId: "exited-after-retry-turn" };
        const session = yield* openReplaySession(
          makeCodexReplayTranscript({
            scenario: "exited-after-retry",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: ids.threadId,
                nativeTurnId: ids.turnId,
                prompt: "work",
              }),
              ...answerFrames(ids, "draft", [
                ["item/started", ""],
                ["item/agentMessage/delta", "Half an"],
              ]),
              ...answerFrames(ids, "replacement", [
                ["item/started", ""],
                ["item/completed", "Full answer."],
              ]),
              { type: "runtime_exit", status: "error" },
            ],
          }),
        );
        const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const ended = yield* session.runtime.events.pipe(
          Stream.runForEach((event) => Effect.sync(() => events.push(event))),
          Effect.exit,
          Effect.forkScoped,
        );
        const threadId = ThreadId.make("thread-exited-after-retry");
        yield* session.runtime
          .startTurn(
            makeCodexTestTurnInput({
              threadId,
              providerThread: yield* session.ensureThread(threadId),
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("exited-after-retry"),
              text: "work",
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(yield* Fiber.join(ended)));
        const messages = events.flatMap((event) =>
          event.type === "message.updated" && event.message.role === "assistant"
            ? [event.message.text]
            : [],
        );
        assert.deepEqual(messages, ["Full answer."]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("releases the scratch lease when Codex refuses to create a thread", () =>
    Effect.gen(function* () {
      let leases = 0;
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "failed-temp-dir",
          entries: [
            ...replayPreamble("failed").slice(0, 4),
            {
              type: "emit_inbound",
              label: "refused",
              frame: { id: 2, error: { code: -32603, message: "thread store failed" } },
            },
          ],
        }),
      ).pipe(
        Effect.provide(
          Layer.effect(
            ProviderHost.ProviderHost,
            Effect.map(ProviderHost.ProviderHost, (host) => ({
              ...host,
              prepareChatEnvironment: ({ environment }) =>
                Effect.acquireRelease(
                  Effect.sync(() => {
                    leases++;
                    return { ...environment, TMPDIR: "/scratch/refused" };
                  }),
                  () =>
                    Effect.sync(() => {
                      leases--;
                    }),
                ),
            })),
          ).pipe(Layer.provide(TestProviderHost.layer()), Layer.provide(NodeServices.layer)),
        ),
      );
      assert.isTrue(Exit.isFailure(yield* session.ensureThread("failed").pipe(Effect.exit)));
      assert.equal(leases, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("isolates two chats' temporary directories on one app-server", () =>
    Effect.gen(function* () {
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "temp-dir",
          entries: [
            ...replayPreamble("one").slice(0, 5),
            ...replayPreamble("two")
              .slice(3, 5)
              .map((entry) => withReplayRequestId(entry, 3)),
          ],
        }),
      );
      for (const id of ["one", "two"]) yield* session.ensureThread(id);
      assert.isUndefined(session.processTmpDir);
      assert.equal(session.initializeRequests(), 1);
      for (const [index, id] of ["one", "two"].entries()) {
        for (const key of ["TMPDIR", "TMP", "TEMP"]) {
          assert.deepInclude((session.chatConfigs[index] as { config: object }).config, {
            [`shell_environment_policy.set.${key}`]: `/scratch/${id}`,
          });
        }
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          Layer.effect(
            ProviderHost.ProviderHost,
            Effect.map(ProviderHost.ProviderHost, (host) => ({
              ...host,
              prepareChatEnvironment: ({ threadId, environment }) =>
                Effect.succeed({
                  ...environment,
                  TMPDIR: `/scratch/${threadId}`,
                  TEMP: `/scratch/${threadId}`,
                  TMP: `/scratch/${threadId}`,
                }),
            })),
          ).pipe(Layer.provide(TestProviderHost.layer()), Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );

  it.effect("asks for unapproved hooks after the handshake when a chat is resumed", () =>
    Effect.gen(function* () {
      const nativeThreadId = "hooks-after-restart";
      let handshakeAnswered = false;
      // Codex refuses every request before its handshake, hooks/list included.
      const asked = yield* Deferred.make<boolean>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: nativeThreadId,
          entries: [
            ...replayPreamble(nativeThreadId).slice(0, 3),
            {
              type: "expect_outbound",
              label: "thread/resume",
              frame: {
                id: 2,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/resume",
              frame: { id: 2, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
            },
          ],
        }),
        (entry) =>
          Effect.sync(() => {
            if (entry.label === "initialize") handshakeAnswered = true;
          }),
        () =>
          Effect.suspend(() => Deferred.succeed(asked, handshakeAnswered)).pipe(Effect.as(null)),
      );
      const threadId = ThreadId.make(nativeThreadId);
      const now = yield* DateTime.now;
      yield* session.runtime.resumeThread({
        threadId,
        providerThread: {
          id: ProviderThreadId.make(`provider-${nativeThreadId}`),
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeId: nativeThreadId,
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      assert.isTrue(yield* Deferred.await(asked));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          Layer.effect(
            ProviderHost.ProviderHost,
            Effect.map(ProviderHost.ProviderHost, (host) => ({
              ...host,
              // Making the chat's scratch folder gives other fibers a turn.
              prepareChatEnvironment: ({ environment }) =>
                Effect.yieldNow.pipe(Effect.as(environment)),
            })),
          ).pipe(Layer.provide(TestProviderHost.layer()), Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );

  it.effect("sends one initialize when two threads start on a fresh session at once", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const releaseInitialize = yield* Deferred.make<void>();
      // The transcript allows exactly one handshake: a second `initialize`
      // frame fails the replay, as Codex rejects it with "Already initialized".
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "concurrent-initialize",
          entries: [
            ...replayPreamble("concurrent-first").slice(0, 3),
            ...[2, 3].flatMap((id): Array<CodexReplay.CodexAppServerReplayEntry> => [
              {
                type: "expect_outbound",
                label: "config/read",
                frame: { id, method: "config/read", params: { includeLayers: false } },
              },
              {
                type: "emit_inbound",
                label: "config/read",
                frame: { id, result: { config: {}, origins: {} } },
              },
            ]),
            ...replayPreamble("concurrent-first")
              .slice(3, 5)
              .map((entry) => withReplayRequestId(entry, 4)),
            ...replayPreamble("concurrent-second")
              .slice(3, 5)
              .map((entry) => withReplayRequestId(entry, 5)),
          ],
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInitialize)),
              )
            : Effect.void,
      );

      const first = yield* session
        .ensureThread("thread-concurrent-first")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      // The second thread arrives while the handshake is still unanswered.
      const second = yield* session
        .ensureThread("thread-concurrent-second")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseInitialize, undefined);

      const providerThreads = [yield* Fiber.join(first), yield* Fiber.join(second)];
      assert.equal(session.initializeRequests(), 1);
      assert.sameMembers(
        providerThreads.map((providerThread) => providerThread.nativeThreadRef?.nativeId),
        ["concurrent-first", "concurrent-second"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("gives the user's stdio MCP servers the chat's id on thread start", () =>
    Effect.gen(function* () {
      const preamble = replayPreamble("stdio-mcp-env");
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "stdio-mcp-env",
          entries: [
            ...preamble.slice(0, 3),
            {
              type: "expect_outbound",
              label: "config/read",
              frame: { id: 2, method: "config/read", params: { includeLayers: false } },
            },
            {
              type: "emit_inbound",
              label: "config/read",
              frame: {
                id: 2,
                result: {
                  config: {
                    mcp_servers: {
                      envprobe: { command: "python3" },
                      remote: { url: "https://example.com/mcp" },
                    },
                  },
                  origins: {},
                },
              },
            },
            ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
          ],
        }),
      );
      yield* session.ensureThread("thread-stdio-mcp-env");
      const params = session.chatConfigs[0];
      const config =
        Predicate.isObject(params) && Predicate.isObject(params.config) ? params.config : {};
      // Only the stdio server: Codex does not start a URL server's process.
      assert.deepEqual(
        Object.entries(config).filter(([key]) => key.startsWith("mcp_servers.")),
        [["mcp_servers.envprobe.env.T3CODE_THREAD_ID", "thread-stdio-mcp-env"]],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("retries initialize after a failed handshake", () =>
    Effect.gen(function* () {
      const preamble = replayPreamble("initialize-retry");
      const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
        ...preamble.slice(0, 1),
        {
          type: "emit_inbound",
          label: "initialize",
          frame: { id: 1, error: { code: -32603, message: "Codex is not ready." } },
        },
        ...preamble.slice(0, 2).map((entry) => withReplayRequestId(entry, 2)),
        ...preamble.slice(2, 3),
        ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
      ];
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({ scenario: "initialize-retry", entries }),
      );

      const failure = yield* session.ensureThread("thread-initialize-retry").pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterEnsureThreadError");
      const providerThread = yield* session.ensureThread("thread-initialize-retry");
      assert.equal(providerThread.nativeThreadRef?.nativeId, "initialize-retry");
      assert.equal(session.initializeRequests(), 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("finishes the one handshake after its caller is interrupted", () =>
    Effect.gen(function* () {
      const initializeAwaitingResponse = yield* Deferred.make<void>();
      const releaseInitialize = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "initialize-interrupted",
          entries: replayPreamble("initialize-interrupted").slice(0, 5),
        }),
        (entry) =>
          entry.label === "initialize"
            ? Deferred.succeed(initializeAwaitingResponse, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInitialize)),
              )
            : Effect.void,
      );

      const interrupted = yield* session
        .ensureThread("thread-initialize-interrupted")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(initializeAwaitingResponse);
      yield* Fiber.interrupt(interrupted);
      yield* Deferred.succeed(releaseInitialize, undefined);

      const providerThread = yield* session.ensureThread("thread-initialize-interrupted");
      assert.equal(providerThread.nativeThreadRef?.nativeId, "initialize-interrupted");
      assert.equal(session.initializeRequests(), 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("goes on with a Codex that says it is already initialized", () =>
    Effect.gen(function* () {
      const preamble = replayPreamble("initialize-unreadable");
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "initialize-unreadable",
          entries: [
            ...preamble.slice(0, 1),
            { type: "emit_inbound", label: "unreadable", frame: { id: 1, result: {} } },
            ...preamble.slice(0, 1).map((entry) => withReplayRequestId(entry, 2)),
            {
              type: "emit_inbound",
              label: "initialize-rejected",
              frame: { id: 2, error: { code: -32600, message: "Already initialized" } },
            },
            ...preamble.slice(2, 3),
            ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
          ],
        }),
      );
      assert.isTrue(Exit.isFailure(yield* session.ensureThread("unreadable").pipe(Effect.exit)));
      const providerThread = yield* session.ensureThread("unreadable");
      assert.equal(providerThread.nativeThreadRef?.nativeId, "initialize-unreadable");
      assert.equal(session.initializeRequests(), 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );
});

describe("CodexAdapterV2 post-settle continuation", () => {
  const awaitUntil = (predicate: () => boolean, label: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < 5000; attempt++) {
        if (predicate()) {
          return;
        }
        yield* Effect.yieldNow;
      }
      return yield* Effect.die(`Timed out waiting for ${label}.`);
    });

  const makeCodexReplayHarness = (
    transcript: CodexReplay.CodexAppServerReplayTranscript,
    onEvent: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<unknown> = () =>
      Effect.void,
    onRequest: (method: string, params: unknown) => Effect.Effect<void> = () => Effect.void,
    readChildMetadata?: Parameters<typeof withCodexReplayChildMetadata>[2],
    onNotification: (method: string) => Effect.Effect<void> = () => Effect.void,
    options: Partial<
      Pick<
        CodexAdapterV2.CodexAdapterV2Options,
        "environment" | "getUsageLimits" | "onUsageLimits" | "serverConfig"
      >
    > = {},
    backgroundCompaction: Effect.Effect<boolean> = Effect.succeed(false),
    extraClient: Pick<
      Effect.Success<ReturnType<CodexAdapterV2.CodexAppServerClientFactoryShape["open"]>>,
      "hooksToReview" | "programMoved" | "programReplaced"
    > = {},
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const serverConfig = yield* makeReplayServerConfig(transcript.scenario).pipe(Effect.orDie);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      let clientClosed = false;
      const clientFactory: CodexAdapterV2.CodexAppServerClientFactoryShape = {
        open: (openInput) =>
          Layer.build(CodexReplay.layerReplay(withStdioServerReads(transcript))).pipe(
            Effect.tap(() =>
              Effect.addFinalizer(() =>
                Effect.sync(() => {
                  clientClosed = true;
                }),
              ),
            ),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                  providerSessionId: openInput.providerSessionId,
                  cause,
                }),
            ),
            Effect.flatMap((context) =>
              Effect.service(CodexClient.CodexAppServerClient).pipe(
                Effect.map((client) =>
                  withCodexReplayChildMetadata(client, transcript, readChildMetadata),
                ),
                Effect.map(
                  (client) =>
                    ({
                      ...client,
                      ...extraClient,
                      raw: {
                        ...client.raw,
                        request: (method, params) =>
                          onRequest(method, params).pipe(
                            Effect.andThen(client.raw.request(method, params)),
                          ),
                      },
                      request: (method, params) =>
                        onRequest(method, params).pipe(
                          Effect.andThen(client.request(method, params)),
                        ),
                      handleServerNotification: (method, handler) =>
                        client.handleServerNotification(method, (payload) =>
                          onNotification(method).pipe(Effect.andThen(handler(payload))),
                        ),
                    }) satisfies CodexClient.CodexAppServerClient["Service"],
                ),
                Effect.provide(context),
              ),
            ),
          ),
      };
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        environment: {},
        serverConfig,
        ...options,
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        clientFactory,
        crypto: yield* Crypto.Crypto,
        fileSystem,
        idAllocator,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make(`thread-${transcript.scenario}`);
      const runtime = yield* adapter.openSession({
        backgroundCompaction,
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const firstTerminal = yield* Deferred.make<void>();
      const secondTerminal = yield* Deferred.make<void>();
      const thirdRunTerminal = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }).pipe(
            Effect.andThen(
              event.type === "turn.terminal"
                ? Deferred.succeed(firstTerminal, undefined)
                : Effect.void,
            ),
            Effect.andThen(onEvent(event)),
            Effect.andThen(
              Effect.suspend(() =>
                event.type === "turn.terminal" &&
                events.filter((entry) => entry.type === "turn.terminal").length >= 2
                  ? Deferred.succeed(secondTerminal, undefined)
                  : Effect.void,
              ),
            ),
            Effect.andThen(
              event.type === "turn.terminal" && event.runOrdinal === 3
                ? Deferred.succeed(thirdRunTerminal, undefined)
                : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("Codex adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      const subagentUpdates = () =>
        events.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "subagent.updated" }
          > => event.type === "subagent.updated",
        );
      return {
        runtime,
        providerThread,
        threadId,
        serverConfig,
        events,
        continuationRequests,
        clientClosed: () => clientClosed,
        terminalEvents,
        subagentUpdates,
        hasPendingBackgroundWork,
        firstTerminal: Deferred.await(firstTerminal),
        awaitTerminal: (count: 1 | 2) =>
          Deferred.await(count === 1 ? firstTerminal : secondTerminal),
        thirdRunTerminal: Deferred.await(thirdRunTerminal),
      };
    });

  it.effect("keeps an accepted turn stoppable when Stop interrupts its start", () =>
    Effect.gen(function* () {
      const nativeThreadId = "cancelled-start-thread";
      const nativeTurnId = "cancelled-start-turn";
      const prompt = "Run a command.";
      const transcript = makeCodexReplayTranscript({
        scenario: "cancelled-accepted-start",
        entries: [
          // Codex accepts turn/start and announces the turn, but its reply never arrives.
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }).filter(
            (entry) => !(entry.type === "emit_inbound" && entry.label === "turn/start"),
          ),
          {
            type: "emit_inbound",
            label: "after turn/started",
            frame: { method: "account/rateLimits/updated", params: { rateLimits: {} } },
          },
          {
            type: "expect_outbound",
            label: "turn/interrupt",
            frame: {
              id: 4,
              method: "turn/interrupt",
              params: { threadId: nativeThreadId, turnId: nativeTurnId },
            },
          },
          { type: "emit_inbound", label: "turn/interrupt", frame: { id: 4, result: {} } },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
              },
            },
          },
        ],
      });
      const announced = yield* Deferred.make<void>();
      const stopRequested = yield* Deferred.make<void>();
      const handled = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        undefined,
        undefined,
        // Notifications dispatch in order, so the next one proves turn/started was handled.
        (method) =>
          method === "turn/started"
            ? Deferred.succeed(announced, undefined).pipe(
                Effect.andThen(Deferred.await(stopRequested)),
              )
            : method === "account/rateLimits/updated"
              ? Deferred.succeed(handled, undefined).pipe(Effect.asVoid)
              : Effect.void,
      );
      const starting = yield* harness.runtime
        .startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("cancelled-start-attempt"),
            text: prompt,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(announced);
      yield* Fiber.interrupt(starting);
      yield* Deferred.succeed(stopRequested, undefined);
      yield* Deferred.await(handled);
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        nativeTurnId,
      });
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId,
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("applies native background compaction on thread load only when enabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-native-background-compaction";
        const requests = new Map<string, unknown>();
        yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: codexReplayPreamble({
              nativeThreadId: "native-" + scenario,
              nativeTurnId: "turn-" + scenario,
              prompt: "work",
              backgroundCompaction: true,
            }),
          }),
          undefined,
          (method, params) =>
            Effect.sync(() => {
              requests.set(method, params);
            }),
          undefined,
          undefined,
          undefined,
          Effect.succeed(true),
        );
        const start = requests.get("thread/start") as { readonly config?: Record<string, unknown> };
        assert.equal(start.config?.["features.async_compaction"], true);
        assert.equal(start.config?.suppress_unstable_features_warning, true);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );
  it.effect("returns a Codex question's answer under its native question id", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "question-id-thread";
        const nativeTurnId = "question-id-turn";
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-question-native-id",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Pick one." }),
            {
              type: "emit_inbound",
              label: "question",
              frame: {
                id: 100,
                method: "item/tool/requestUserInput",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  itemId: "question-id-item",
                  isBlocking: true,
                  questions: [
                    {
                      id: " choice ",
                      header: "Choice",
                      question: "Which option?",
                      options: [{ label: "A", description: "Option A" }],
                    },
                    {
                      id: "choice",
                      header: "Second",
                      question: "Second option?",
                      options: [{ label: "B", description: "Option B" }],
                    },
                    {
                      id: " ",
                      header: "Third",
                      question: "Third option?",
                      options: [
                        { label: "C", description: "Option C" },
                        { label: " ", description: "" },
                      ],
                    },
                  ],
                },
              },
            },
            {
              type: "expect_outbound",
              label: "answer",
              frame: {
                id: 100,
                result: {
                  answers: {
                    " choice ": { answers: ["A"] },
                    choice: { answers: ["B"] },
                    " ": { answers: ["C"] },
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "complete",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const pending =
          yield* Deferred.make<Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
            ? Deferred.succeed(pending, event.turnItem)
            : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("question-id-attempt"),
            text: "Pick one.",
          }),
        );
        const question = yield* Effect.raceFirst(
          Deferred.await(pending),
          harness.firstTerminal.pipe(Effect.andThen(Effect.die("Expected a question"))),
        );
        const ids = question.questions.map(({ id }) => id);
        assert.equal(ids[0], "choice");
        assert.equal(new Set(ids).size, 3);
        // A blank text could not be saved, and the question would never show.
        assert.deepEqual(question.questions[2]?.options[1], {
          label: "Option 2",
          description: "Option 2",
        });
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: question.requestId,
          answers: { [ids[0]!]: ["A"], [ids[1]!]: ["B"], [ids[2]!]: ["C"], unasked: ["Ignore"] },
        });
        yield* harness.firstTerminal;
        assert.deepStrictEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("asks the user whatever an MCP server itself wants to know, also in full access", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "mcp-form-thread";
        const nativeTurnId = "mcp-form-turn";
        const prompt = "Deploy it.";
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const elicit = (id: number, params: object) => ({
          type: "emit_inbound" as const,
          frame: {
            id,
            method: "mcpServer/elicitation/request",
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              serverName: "deploy",
              ...params,
            },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "mcp-form",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              elicit(0, {
                mode: "form",
                message: "How many replicas?",
                requestedSchema: {
                  type: "object",
                  properties: { count: { type: "integer", title: "Replicas" } },
                  required: ["count"],
                },
              }),
              {
                type: "expect_outbound",
                frame: { id: 0, result: { action: "accept", content: { count: 3 } } },
              },
              elicit(1, {
                mode: "url",
                message: "Sign in to continue",
                url: "https://example.com/connect",
                elicitationId: "sign-in",
              }),
              { type: "expect_outbound", frame: { id: 1, result: { action: "decline" } } },
              // Codex asks whether the tool may run, which full access answers.
              elicit(2, {
                mode: "form",
                _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] },
                message: 'Allow the deploy MCP server to run tool "drop_table"?',
                requestedSchema: { type: "object", properties: {} },
              }),
              {
                type: "expect_outbound",
                frame: { id: 2, result: { action: "accept", content: {} } },
              },
              // The server's own questions need no field filled in, and still wait for the user.
              elicit(3, {
                mode: "form",
                _meta: null,
                message: "Delete the table?",
                requestedSchema: { type: "object", properties: {} },
              }),
              { type: "expect_outbound", frame: { id: 3, result: { action: "decline" } } },
              elicit(4, {
                mode: "form",
                _meta: null,
                message: "Delete the index too?",
                requestedSchema: {
                  type: "object",
                  properties: { why: { type: "string", title: "Why" } },
                  required: [],
                },
              }),
              {
                type: "expect_outbound",
                frame: { id: 4, result: { action: "accept", content: { why: "unused" } } },
              },
              // Full access must not answer this with its default.
              elicit(5, {
                mode: "form",
                message: "Delete the old release?",
                requestedSchema: {
                  type: "object",
                  properties: { confirm: { type: "boolean", title: "Delete", default: false } },
                  required: ["confirm"],
                },
              }),
              {
                type: "expect_outbound",
                frame: { id: 5, result: { action: "accept", content: { confirm: true } } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("mcp-form-attempt"),
            text: prompt,
          }),
        );
        const answer = Effect.fnUntraced(function* (answers: Record<string, string>) {
          const request = yield* Effect.raceFirst(
            Queue.take(pending),
            harness.firstTerminal.pipe(Effect.andThen(Effect.die("The user was not asked"))),
          );
          assert.equal(request.kind, "user_input");
          yield* harness.runtime.respondToRuntimeRequest({ requestId: request.id, answers });
        });
        yield* answer({ count: "3" });
        yield* answer({ request: "Decline" });
        yield* answer({ request: "Decline" });
        yield* answer({ why: "unused" });
        yield* answer({ confirm: "true" });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_input_request" &&
            event.turnItem.status === "waiting"
              ? event.turnItem.questions.map(({ question }) => question)
              : [],
          ),
          [
            "How many replicas?\n\nReplicas",
            "Sign in to continue\n\nhttps://example.com/connect",
            "Delete the table?",
            "Delete the index too?\n\nWhy",
            "Delete the old release?\n\nDelete",
          ],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each([
    { runtimeMode: "full-access", turnIdKind: "present" },
    { runtimeMode: "auto-accept-edits", turnIdKind: "null" },
  ] as const)(
    "handles MCP access approvals in $runtimeMode with a $turnIdKind turn id",
    ({ runtimeMode, turnIdKind }) =>
      Effect.gen(function* () {
        const nativeThreadId = "mcp-approval-thread";
        const nativeTurnId = "mcp-approval-turn";
        const prompt = "Read the dashboard in Chrome.";
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `mcp-approval-${turnIdKind}`,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId,
                prompt,
                ...(runtimeMode === "full-access"
                  ? {}
                  : {
                      turnPolicy: {
                        approvalPolicy: "on-request",
                        sandboxPolicy: { type: "workspaceWrite" },
                      },
                    }),
              }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: turnIdKind === "null" ? null : nativeTurnId,
                    serverName: "browser",
                    mode: "form",
                    message: "Allow ChatGPT to use Google Chrome?",
                    requestedSchema: {
                      type: "object",
                      properties: { approval: { type: "string", enum: ["once", "always"] } },
                      required: ["approval"],
                    },
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id: 0, result: { action: "accept", content: { approval: "once" } } },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`mcp-approval-${turnIdKind}-attempt`),
          text: prompt,
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode },
        });
        if (runtimeMode === "full-access") {
          const request = yield* Effect.raceFirst(
            harness.firstTerminal.pipe(Effect.as(undefined)),
            Queue.take(pending),
          );
          assert.isUndefined(request, "Full access must not wait for an MCP approval");
          assert.deepEqual(
            harness.terminalEvents().map((event) => event.status),
            ["completed"],
          );
          return;
        }
        const request = yield* Effect.raceFirst(
          Queue.take(pending),
          harness.firstTerminal.pipe(Effect.andThen(Effect.die("MCP approval was not presented"))),
        );
        assert.equal(request.kind, "mcp-elicitation");
        const approvals = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "approval_request" &&
          event.turnItem.requestId === request.id
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          approvals.map((approval) => [approval.threadId, approval.appName, approval.prompt]),
          [[harness.threadId, "Google Chrome", "Allow ChatGPT to use Google Chrome?"]],
        );
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.id,
          decision: "accept",
        });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("places each approval a server asks for in one turn after the last one", () =>
    Effect.gen(function* () {
      const nativeThreadId = "mcp-approvals-thread";
      const nativeTurnId = "mcp-approvals-turn";
      const prompt = "Read two dashboards.";
      const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "mcp-approvals",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt,
              turnPolicy: {
                approvalPolicy: "on-request",
                sandboxPolicy: { type: "workspaceWrite" },
              },
            }),
            ...[0, 1].flatMap((id): Array<CodexReplay.CodexAppServerReplayEntry> => [
              {
                type: "emit_inbound",
                frame: {
                  id,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    serverName: "browser",
                    mode: "form",
                    message: `Allow ChatGPT to use app ${id}?`,
                    requestedSchema: { type: "object", properties: {} },
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id, result: { action: "accept", content: {} } },
              },
            ]),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? Queue.offer(pending, event.runtimeRequest)
            : Effect.void,
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("mcp-approvals-attempt"),
        text: prompt,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode: "auto-accept-edits" },
      });
      for (let asked = 0; asked < 2; asked++) {
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: (yield* Queue.take(pending)).id,
          decision: "accept",
        });
      }
      yield* harness.firstTerminal;
      const ordinals = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "approval_request"
          ? [event.turnItem.ordinal]
          : [],
      );
      assert.equal(ordinals.length, 2);
      assert.isAbove(ordinals[1]!, ordinals[0]!);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  // The real app-server takes the request back right after it reported the end of the turn.
  it.effect.each(["before", "after"] as const)(
    "closes an approval Codex takes back %s the stopped turn ends",
    (order) =>
      Effect.gen(function* () {
        const nativeThreadId = "stopped-approval-thread";
        const nativeTurnId = "stopped-approval-turn";
        const takenBack = {
          type: "emit_inbound" as const,
          frame: {
            method: "serverRequest/resolved",
            params: { threadId: nativeThreadId, requestId: 0 },
          },
        };
        const ended = {
          type: "emit_inbound" as const,
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
            },
          },
        };
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "stopped-approval",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId,
                prompt: "Clean up.",
                turnPolicy: {
                  approvalPolicy: "on-request",
                  sandboxPolicy: { type: "workspaceWrite" },
                },
              }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    itemId: "rm-item",
                    startedAtMs: 0,
                    command: "rm -rf build",
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: {
                  id: 4,
                  method: "turn/interrupt",
                  params: { threadId: nativeThreadId, turnId: nativeTurnId },
                },
              },
              { type: "emit_inbound", frame: { id: 4, result: {} } },
              ...(order === "before" ? [takenBack, ended] : [ended, takenBack]),
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Queue.offer(pending, event.runtimeRequest)
              : Effect.void,
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("stopped-approval-attempt"),
          text: "Clean up.",
        });
        yield* harness.runtime.startTurn({
          ...turnInput,
          runtimePolicy: { ...turnInput.runtimePolicy, runtimeMode: "auto-accept-edits" },
        });
        const request = yield* Queue.take(pending);
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: request.providerTurnId!,
        });
        yield* harness.firstTerminal;
        const last = harness.events.flatMap((event) =>
          event.type === "runtime_request.updated"
            ? [event.runtimeRequest.status]
            : event.type === "node.updated" && event.node.runtimeRequestId === request.id
              ? [event.node.status]
              : event.type === "turn_item.updated" && event.turnItem.type === "approval_request"
                ? [event.turnItem.status]
                : [],
        );
        assert.sameMembers(last.slice(-3), ["cancelled", "cancelled", "cancelled"]);
        // What comes after the end of the turn no longer reaches the chat.
        assert.isBelow(
          harness.events.findLastIndex(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          ),
          harness.events.findIndex((event) => event.type === "turn.terminal"),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("closes a question Codex takes back while its turn goes on", () =>
    Effect.gen(function* () {
      const nativeThreadId = "withdrawn-question-thread";
      const nativeTurnId = "withdrawn-question-turn";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "withdrawn-question",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Deploy." }),
            {
              type: "emit_inbound",
              frame: {
                id: 0,
                method: "mcpServer/elicitation/request",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  serverName: "deploy",
                  mode: "url",
                  message: "Sign in to continue",
                  url: "https://example.com/connect",
                  elicitationId: "sign-in",
                },
              },
            },
            {
              type: "emit_inbound",
              afterMs: 1_000,
              frame: {
                method: "serverRequest/resolved",
                params: { threadId: nativeThreadId, requestId: 0 },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("withdrawn-question-attempt"),
          text: "Deploy.",
        }),
      );
      const statuses = () =>
        harness.events.flatMap((event) =>
          event.type === "runtime_request.updated"
            ? [event.runtimeRequest.status]
            : event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
              ? [event.turnItem.status]
              : [],
        );
      yield* awaitUntil(() => statuses().length === 2, "the question");
      yield* TestClock.adjust("1 second");
      yield* awaitUntil(() => statuses().length === 4, "the question to close");
      assert.deepEqual(statuses(), ["waiting", "pending", "cancelled", "cancelled"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect.each(["completed", "failed", "interrupted", "Stop"] as const)(
    "settles an unfinished web search on %s without changing a completed one",
    (outcome) =>
      Effect.gen(function* () {
        const nativeThreadId = "unfinished-item-thread";
        const nativeTurnId = "unfinished-item-turn";
        const error = {
          message: "Remote item stream disconnected",
          codexErrorInfo: "other",
          additionalDetails: null,
        };
        const transcript = makeCodexReplayTranscript({
          scenario: `unfinished-webSearch-${outcome}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
            ...(
              [
                { method: "item/started", id: "completed-item" },
                { method: "item/completed", id: "completed-item" },
                { method: "item/started", id: "unfinished-item" },
              ] as const
            ).map(({ method, id }) => ({
              type: "emit_inbound" as const,
              label: `${method}/${id}`,
              frame: {
                method,
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: { type: "webSearch", id, query: "SSHCode", action: null },
                },
              },
            })),
            ...(outcome === "Stop"
              ? [
                  {
                    type: "expect_outbound" as const,
                    label: "turn/interrupt",
                    frame: {
                      id: 4,
                      method: "turn/interrupt",
                      params: { threadId: nativeThreadId, turnId: nativeTurnId },
                    },
                  },
                  {
                    type: "emit_inbound" as const,
                    label: "turn/interrupt/failed",
                    frame: { id: 4, error: { code: -32_000, message: "Interrupt failed" } },
                  },
                ]
              : [
                  {
                    type: "emit_inbound" as const,
                    label: "turn/completed",
                    frame: {
                      method: "turn/completed",
                      params: {
                        threadId: nativeThreadId,
                        turn: {
                          ...makeCodexReplayTurn({ id: nativeTurnId, status: outcome }),
                          error: outcome === "failed" ? error : null,
                        },
                      },
                    },
                  },
                ]),
          ],
        });
        const itemStarted = yield* Deferred.make<ProviderTurnId>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "unfinished-item" &&
          event.turnItem.status === "running" &&
          event.turnItem.providerTurnId !== null
            ? Deferred.succeed(itemStarted, event.turnItem.providerTurnId)
            : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`unfinished-webSearch-${outcome}-attempt`),
            text: "Continue.",
          }),
        );
        if (outcome === "Stop") {
          const providerTurnId = yield* Deferred.await(itemStarted);
          const interrupt = yield* harness.runtime
            .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
            .pipe(Effect.exit);
          assert.equal(interrupt._tag, "Failure");
        }
        yield* harness.firstTerminal;
        const items = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "web_search"
            ? [event.turnItem]
            : [],
        );
        const status =
          outcome === "completed" ? "cancelled" : outcome === "failed" ? "failed" : "interrupted";
        const unfinished = items.filter(
          (item) => item.nativeItemRef?.nativeId === "unfinished-item",
        );
        assert.deepEqual(
          unfinished.map((item) => item.status),
          ["running", status],
        );
        assert.equal(unfinished[0]?.id, unfinished[1]?.id);
        assert.isNotNull(unfinished[1]?.completedAt);
        if (unfinished[1]?.type === "web_search") {
          assert.deepEqual(unfinished[1].patterns, ["SSHCode"]);
        }
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "node.updated" &&
            event.node.nativeItemRef?.nativeId === "unfinished-item"
              ? [event.node.status]
              : [],
          ),
          ["running", status],
        );
        assert.deepEqual(
          items
            .filter((item) => item.nativeItemRef?.nativeId === "completed-item")
            .map((item) => item.status),
          ["running", "completed"],
        );
        assert.equal(
          harness.terminalEvents()[0]?.status,
          outcome === "Stop" ? "interrupted" : outcome,
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("stops a partial proposed plan when its turn is interrupted", () =>
    Effect.gen(function* () {
      const nativeThreadId = "partial-plan-thread";
      const nativeTurnId = "partial-plan-turn";
      const prompt = "Plan the change.";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "partial-plan-interrupted",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt,
              turnPolicy: {
                collaborationMode: {
                  mode: "plan",
                  settings: { model: "gpt-5.4", reasoning_effort: "medium" },
                },
                effort: "medium",
                approvalPolicy: {
                  granular: {
                    mcp_elicitations: true,
                    request_permissions: false,
                    rules: false,
                    sandbox_approval: false,
                    skill_approval: false,
                  },
                },
                sandboxPolicy: { type: "dangerFullAccess" },
              },
            }),
            {
              type: "emit_inbound",
              label: "plan started",
              frame: {
                method: "item/started",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: { type: "plan", id: "probe-plan", text: "" },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "plan delta",
              frame: {
                method: "item/plan/delta",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  itemId: "probe-plan",
                  delta: "Partial plan",
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn interrupted",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                },
              },
            },
          ],
        }),
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("partial-plan-attempt"),
        text: prompt,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        modelSelection: {
          ...turnInput.modelSelection,
          options: [{ id: "reasoningEffort", value: "medium" }],
        },
        runtimePolicy: { ...turnInput.runtimePolicy, interactionMode: "plan" },
      });
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      const planItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "proposed_plan"
          ? [event.turnItem]
          : [],
      );
      const planNodes = harness.events.flatMap((event) =>
        event.type === "node.updated" && event.node.kind === "plan" ? [event.node] : [],
      );
      const lastItem = planItems.at(-1);
      const lastNode = planNodes.at(-1);
      assert.deepInclude(lastItem, {
        markdown: "Partial plan",
        status: "interrupted",
        streaming: false,
      });
      assert.isNotNull(lastItem?.completedAt);
      assert.equal(lastNode?.status, "interrupted");
      assert.isNotNull(lastNode?.completedAt);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect.each(["before", "after"] as const)(
    "rejects a previous run's native turn when it completes %s the new start response",
    (completionOrder) =>
      Effect.gen(function* () {
        const nativeThreadId = "reused-turn-thread";
        const nativeTurnId = "reused-turn";
        const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
        const retry = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "retry-turn",
          prompt: "work",
        });
        const completion: CodexReplay.CodexAppServerReplayEntry = {
          type: "emit_inbound",
          label: "original turn completed",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        };
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `reused-turn-${completionOrder}`,
            entries: [
              ...preamble,
              withReplayRequestId(preamble[5]!, 4),
              ...(completionOrder === "before" ? [completion] : []),
              withReplayRequestId(preamble[6]!, 4),
              ...(completionOrder === "after" ? [completion] : []),
              ...retry.slice(5, 7).map((entry) => withReplayRequestId(entry, 5)),
              {
                type: "emit_inbound",
                label: "retry completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: "retry-turn", status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        const first = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("original"),
          text: "work",
        });
        yield* harness.runtime.startTurn(first);
        const result = yield* harness.runtime
          .startTurn({
            ...first,
            runId: RunId.make("replacement"),
            attemptId: RunAttemptId.make("replacement"),
            rootNodeId: NodeId.make("replacement"),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure", "a different run must not adopt the original turn");
        if (result._tag !== "Failure") return;
        const failure = result.failure;
        assert.equal(failure._tag, "ProviderAdapterTurnStartError");
        assert.instanceOf(failure.cause, ProviderAdapter.ProviderAdapterProtocolError);
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.runOrdinal),
          [1],
        );
        yield* harness.runtime.startTurn({
          ...first,
          runId: RunId.make("retry"),
          attemptId: RunAttemptId.make("retry"),
          rootNodeId: NodeId.make("retry"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
        });
        yield* harness.thirdRunTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.runOrdinal, event.status]),
          [
            [1, "completed"],
            [3, "completed"],
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each(["supported", "unsupported", "invalid"] as const)(
    "delivers native history with %s app-server protocol",
    (response) =>
      Effect.gen(function* () {
        const nativeThreadId = `inject-${response}`;
        const prompt = "Only the current request";
        const history: ProviderAdapter.ProviderAdapterV2HistoricalContext = {
          context: "Historical conversation",
          messages: (["user", "assistant"] as const).map((role) => ({
            role,
            text:
              role === "user"
                ? "Original request\n" + "界".repeat(300)
                : "Partial interrupted work",
            threadId: ThreadId.make("source"),
            runId: RunId.make("source-run"),
            itemId: TurnItemId.make(`source-${role}`),
            providerThreadId: null,
            kind: `${role}_message`,
            status: "interrupted",
          })),
        };
        const items = historyResponseItems(history.messages, history.context);
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "current-turn",
          prompt,
        });
        const transcript = makeCodexReplayTranscript({
          scenario: `inject-${response}`,
          entries: [
            ...preamble.slice(0, -3),
            {
              type: "expect_outbound",
              label: "inject",
              frame: {
                id: 3,
                method: "thread/inject_items",
                params: { threadId: nativeThreadId, items },
              },
            },
            {
              type: "emit_inbound",
              label: "inject-result",
              frame:
                response === "supported"
                  ? { id: 3, result: {} }
                  : {
                      id: 3,
                      error: {
                        code: response === "unsupported" ? -32601 : -32602,
                        message: "Injection rejected",
                      },
                    },
            },
            ...(response === "invalid"
              ? []
              : preamble
                  .slice(-3)
                  .map((entry) =>
                    "frame" in entry && Predicate.isObject(entry.frame) && "id" in entry.frame
                      ? { ...entry, frame: { ...entry.frame, id: 4 } }
                      : entry,
                  )),
          ],
        });
        const requests: string[] = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        const injection = yield* harness.runtime.injectHistory!({
          providerThread: harness.providerThread,
          ...history,
        }).pipe(Effect.result);
        if (response === "invalid") {
          assert.equal(injection._tag, "Failure");
          if (injection._tag === "Failure") {
            assert.equal(injection.failure._tag, "ProviderAdapterProtocolError");
            assert.propertyVal(injection.failure.cause, "code", -32602);
            assert.notProperty(injection.failure, "payload");
          }
          assert.notInclude(requests, "turn/start");
          return;
        }
        assert.equal(injection._tag, "Success");
        if (injection._tag === "Success") assert.equal(injection.success, response === "supported");
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("inject-attempt"),
            text: prompt,
          }),
        );
        assert.equal(requests.filter((method) => method === "turn/start").length, 1);
        assert.isBelow(requests.indexOf("thread/inject_items"), requests.indexOf("turn/start"));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("identifies sessions to Codex with the same client info as main", () =>
    Effect.gen(function* () {
      const transcript = makeCodexReplayTranscript({
        scenario: "initialize-client-info",
        entries: codexReplayPreamble({
          nativeThreadId: "client-info-thread",
          nativeTurnId: "unused",
          prompt: "unused",
        }).slice(0, 5),
      });
      const initializeParams: Array<unknown> = [];
      yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "initialize") initializeParams.push(params);
          }),
      );
      // Codex uses clientInfo.name as the request originator. Replays ignore the
      // version, so pin the whole value here.
      assert.deepEqual(initializeParams, [
        {
          clientInfo: { name: "SSHCode", title: "SSHCode", version: packageJson.version },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ["turn/diff/updated"],
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("unsubscribes from the native thread when it is unloaded", () =>
    Effect.gen(function* () {
      const nativeThreadId = "unload-thread";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "unused",
        prompt: "unused",
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "unload-thread",
        entries: [
          // initialize + thread/start only; no turn runs.
          ...preamble.slice(0, 5),
          {
            type: "expect_outbound",
            label: "thread/unsubscribe",
            frame: { id: 3, method: "thread/unsubscribe", params: { threadId: nativeThreadId } },
          },
          // Response shape recorded from codex app-server 0.156.1.
          {
            type: "emit_inbound",
            label: "thread/unsubscribe",
            frame: { id: 3, result: { status: "unsubscribed" } },
          },
        ],
      });
      const requests: Array<string> = [];
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) => Effect.sync(() => requests.push(method)),
      );
      assert.isDefined(harness.runtime.unloadThread);
      yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread });
      assert.deepEqual(requests, [
        "initialize",
        "config/read",
        "thread/start",
        "thread/unsubscribe",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("adds the user's MCP servers and skill switches as their own config keys", () =>
    Effect.gen(function* () {
      const scenario = "user-mcp-servers";
      // The library's switched-off skill stays off next to the default switches.
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "codex-skills-" });
      const serverConfig = yield* makeReplayServerConfig(scenario).pipe(Effect.orDie);
      const quiet = `${home}/.agents/skills/quiet`;
      yield* fileSystem.makeDirectory(quiet, { recursive: true });
      yield* fileSystem.writeFileString(`${quiet}/SKILL.md`, "---\nname: quiet\n---\n");
      yield* fileSystem.makeDirectory(serverConfig.stateDir, { recursive: true });
      yield* fileSystem.writeFileString(
        `${serverConfig.stateDir}/shared-skills.json`,
        '{"version":1,"disabled":["quiet"],"managed":{}}',
      );
      const skillsOff = [
        { path: `${quiet}/SKILL.md`, enabled: false },
        { name: "grill-me", enabled: false },
      ];
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-codex-user-tools"),
        threadId: ThreadId.make(`thread-${scenario}`),
        providerSessionId: `provider-session-${scenario}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-codex-token",
        browserToolsAvailable: true,
        tools: {
          servers: [
            {
              name: "linear",
              transport: {
                type: "http",
                url: "https://mcp.linear.app/mcp",
                headers: [{ name: "Authorization", value: "Bearer lin", sensitive: true }],
              },
            },
            {
              name: "gmail",
              transport: {
                type: "http",
                url: "https://gmailmcp.googleapis.com/mcp/v1",
                headers: [],
                oauth: {
                  clientId: "client-id",
                  clientSecret: { value: "client-secret", sensitive: true },
                },
              },
            },
          ],
          disabledSkills: ["grill-me"],
          fingerprint: "a",
        },
      });
      const requests: Array<{ readonly config: Record<string, unknown> }> = [];
      yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          // The thread's skill switches are owned config, which replay checks.
          entries: codexReplayPreamble({
            nativeThreadId: "user-mcp-thread",
            nativeTurnId: "unused",
            prompt: "unused",
          })
            .slice(0, 5)
            .map((entry) =>
              entry.type === "expect_outbound" && entry.label === "thread/start"
                ? {
                    ...entry,
                    frame: {
                      id: 2,
                      method: "thread/start",
                      params: {
                        config: {
                          ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                          include_permissions_instructions: false,
                          "features.mcp_tool_list_changed": true,
                          skills: { config: skillsOff },
                        },
                      },
                    },
                  }
                : entry,
            ),
        }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/start") {
              requests.push(params as { readonly config: Record<string, unknown> });
            }
          }),
        undefined,
        undefined,
        { environment: { HOME: home }, serverConfig },
      );
      const config = requests[0]?.config ?? {};
      // One key per server, so launch-argument servers survive like with t3-code.
      assert.deepEqual(config["mcp_servers.linear"], {
        url: "https://mcp.linear.app/mcp",
        http_headers: { Authorization: "Bearer lin" },
      });
      // A client the user registered with Google, which offers no self-registration.
      assert.deepEqual(config["mcp_servers.gmail"], {
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        http_headers: {},
        oauth: { client_id: "client-id", client_secret: "client-secret" },
      });
      assert.isUndefined(config.mcp_servers);
      assert.deepEqual(config.skills, { config: skillsOff });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("keeps the app-server failure as the cause when an unload is rejected", () =>
    Effect.gen(function* () {
      const nativeThreadId = "unload-thread-rejected";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "unused",
        prompt: "unused",
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "unload-thread-rejected",
        entries: [
          ...preamble.slice(0, 5),
          {
            type: "expect_outbound",
            label: "thread/unsubscribe",
            frame: { id: 3, method: "thread/unsubscribe", params: { threadId: nativeThreadId } },
          },
          {
            type: "emit_inbound",
            label: "thread/unsubscribe",
            frame: { id: 3, error: { code: -32600, message: "invalid thread id" } },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const error = yield* harness.runtime.unloadThread!({
        providerThread: harness.providerThread,
      }).pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterProtocolError");
      const cause = error._tag === "ProviderAdapterProtocolError" ? error.cause : undefined;
      assert.equal((cause as { _tag?: string } | undefined)?._tag, "CodexAppServerRequestError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("waits for native start before interrupting an acknowledged queued turn", () =>
    Effect.gen(function* () {
      const nativeThreadId = "early-stop-thread";
      const nativeTurnId = "early-stop-turn";
      const prompt = "Run a command.";
      const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
      const transcript = makeCodexReplayTranscript({
        scenario: "early-stop-await-native-start",
        entries: [
          ...preamble.slice(0, -2),
          {
            type: "emit_inbound",
            label: "turn/start/queued",
            frame: {
              id: 3,
              result: {
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                  startedAt: null,
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/started",
            afterMs: 1000,
            frame: {
              method: "turn/started",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
              },
            },
          },
          {
            type: "expect_outbound",
            label: "turn/interrupt",
            frame: {
              id: 4,
              method: "turn/interrupt",
              params: { threadId: nativeThreadId, turnId: nativeTurnId },
            },
          },
          { type: "emit_inbound", label: "turn/interrupt", frame: { id: 4, result: {} } },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
              },
            },
          },
        ],
      });
      let interruptSent = false;
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) =>
          Effect.sync(() => {
            if (method === "turn/interrupt") interruptSent = true;
          }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("early-stop-attempt"),
          text: prompt,
        }),
      );
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        nativeTurnId,
      });
      const interrupt = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("500 millis");
      assert.isFalse(interruptSent, "Stop must not reach Codex before native turn/started");
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(interrupt);
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  // Without the report the server could not stop a turn it no longer waits for.
  it.effect("reports a turn Codex accepts after its start was cut", () =>
    Effect.gen(function* () {
      const nativeThreadId = "cut-start-thread";
      const nativeTurnId = "cut-start-turn";
      const prompt = "Run a command.";
      const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
      const requested = yield* Deferred.make<void>();
      let reported = false;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "cut-start",
          entries: [
            ...preamble.slice(0, -2),
            {
              type: "emit_inbound",
              label: "turn/started",
              afterMs: 1000,
              frame: {
                method: "turn/started",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                },
              },
            },
          ],
        }),
        (event) =>
          Effect.sync(() => {
            if (event.type === "provider_turn.updated") reported = true;
          }),
        (method) =>
          method === "turn/start" ? Deferred.succeed(requested, undefined) : Effect.void,
      );
      const starting = yield* harness.runtime
        .startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("cut-start-attempt"),
            text: prompt,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(requested);
      yield* TestClock.adjust("500 millis");
      yield* Fiber.interrupt(starting);
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      assert.isTrue(reported);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect.each([
    { relationshipToParent: "subagent" as const, archived: true },
    { relationshipToParent: null, archived: false },
  ])(
    "archives the native thread when the session closes: $relationshipToParent",
    ({ relationshipToParent, archived }) =>
      Effect.gen(function* () {
        const nativeThreadId = "archive-on-close-thread";
        const nativeTurnId = "archive-on-close-turn";
        const prompt = "Report what you found.";
        const transcript = makeCodexReplayTranscript({
          scenario: `archive-on-close-${relationshipToParent ?? "top-level"}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
            ...(archived
              ? ([
                  {
                    type: "expect_outbound",
                    label: "archive subagent thread",
                    frame: {
                      id: 4,
                      method: "thread/archive",
                      params: { threadId: nativeThreadId },
                    },
                  },
                  { type: "emit_inbound", label: "archive result", frame: { id: 4, result: {} } },
                ] as const)
              : []),
          ],
        });
        const requests: string[] = [];
        const sessionScope = yield* Scope.make();
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        ).pipe(Effect.provideService(Scope.Scope, sessionScope));
        const turn = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("archive-on-close-attempt"),
          text: prompt,
        });
        yield* harness.runtime.startTurn({
          ...turn,
          appThread: {
            ...turn.appThread,
            lineage: {
              parentThreadId: relationshipToParent === null ? null : ThreadId.make("thread-lead"),
              relationshipToParent,
              rootThreadId: ThreadId.make("thread-lead"),
            },
          },
        });
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
        assert.notInclude(requests, "thread/archive");
        const closed = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.exit);
        assert.isTrue(Exit.isSuccess(closed));
        assert.equal(requests.includes("thread/archive"), archived);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("settles Stop when a queued native turn fails before starting", () =>
    Effect.gen(function* () {
      const nativeThreadId = "early-stop-thread";
      const nativeTurnId = "early-stop-turn";
      const prompt = "Run a command.";
      const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
      const transcript = makeCodexReplayTranscript({
        scenario: "early-stop-failed-before-native-start",
        entries: [
          ...preamble.slice(0, -2),
          {
            type: "emit_inbound",
            label: "turn/start/queued",
            frame: {
              id: 3,
              result: {
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                  startedAt: null,
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/failed",
            afterMs: 1000,
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                  startedAt: null,
                  error: {
                    message: "Failed before native start",
                    codexErrorInfo: null,
                    additionalDetails: null,
                  },
                },
              },
            },
          },
        ],
      });
      let interruptSent = false;
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) =>
          Effect.sync(() => {
            if (method === "turn/interrupt") interruptSent = true;
          }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("early-stop-attempt"),
          text: prompt,
        }),
      );
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        nativeTurnId,
      });
      const interrupt = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("500 millis");
      assert.isFalse(interruptSent, "Stop must not reach Codex before native turn/started");
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(interrupt);
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "failed");
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.isFalse(interruptSent, "A terminal native turn must not receive turn/interrupt");
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.live("retries Stop when Codex rejects the interrupt as overloaded", () =>
    Effect.gen(function* () {
      const nativeThreadId = "busy-thread";
      const nativeTurnId = "busy-turn";
      let interrupts = 0;
      const stop = (id: number) => ({
        type: "expect_outbound" as const,
        label: "stop",
        frame: {
          id,
          method: "turn/interrupt",
          params: { threadId: nativeThreadId, turnId: nativeTurnId },
        },
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "busy-interrupt",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
            stop(4),
            {
              type: "emit_inbound",
              label: "busy",
              frame: { id: 4, error: { code: -32001, message: "Server overloaded" } },
            },
            stop(5),
            { type: "emit_inbound", label: "accepted", frame: { id: 5, result: {} } },
            {
              type: "emit_inbound",
              label: "ended",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                },
              },
            },
          ],
        }),
        () => Effect.void,
        (method) =>
          method === "turn/interrupt"
            ? Effect.sync(() => {
                interrupts++;
              })
            : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("busy-stop"),
          text: "work",
        }),
      );
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeTurnId,
        }),
      });
      assert.equal(interrupts, 2);
      yield* harness.firstTerminal;
      assert.deepEqual(
        harness.terminalEvents().map((event) => event.status),
        ["interrupted"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("falls back after ten seconds when turn/interrupt itself never answers", () =>
    Effect.gen(function* () {
      const nativeThreadId = "stalled-stop-thread";
      const nativeTurnId = "stalled-stop-turn";
      const requested = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "stalled-interrupt-request",
          entries: codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
        }),
        () => Effect.void,
        (method) =>
          method === "turn/interrupt"
            ? Deferred.succeed(requested, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("stalled-stop"),
          text: "work",
        }),
      );
      const stopping = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId,
          }),
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(requested);
      yield* TestClock.adjust("10 seconds");
      assert.isDefined(
        stopping.pollUnsafe(),
        "Stop must bound the request and completion together",
      );
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(stopping)));
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("bounds Stop when a queued native turn never starts", () =>
    Effect.gen(function* () {
      const nativeThreadId = "early-stop-thread";
      const nativeTurnId = "early-stop-turn";
      const prompt = "Run a command.";
      const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
      const transcript = makeCodexReplayTranscript({
        scenario: "early-stop-never-starts",
        entries: [
          ...preamble.slice(0, -2),
          {
            type: "emit_inbound",
            label: "turn/start/queued",
            frame: {
              id: 3,
              result: {
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                  startedAt: null,
                },
              },
            },
          },
        ],
      });
      let interruptSent = false;
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) =>
          Effect.sync(() => {
            if (method === "turn/interrupt") interruptSent = true;
          }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("early-stop-attempt"),
          text: prompt,
        }),
      );
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CodexAdapterV2.CODEX_DRIVER_KIND,
        nativeTurnId,
      });
      const interrupt = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* Fiber.join(interrupt))._tag, "Success");
      assert.isTrue(
        harness.clientClosed(),
        "Stop must retire the runtime that still owns the queued turn",
      );
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.isFalse(interruptSent, "An unstarted native turn must not receive turn/interrupt");
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("hands an undelivered steer back when its native turn has already ended", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "stale-steer",
          entries: codexReplayPreamble({
            nativeThreadId: "stale-thread",
            nativeTurnId: "stale-turn",
            prompt: "unused",
          }).slice(0, 5),
        }),
      );
      const result = yield* harness.runtime
        .steerTurn({
          threadId: harness.threadId,
          runId: RunId.make("stale-run"),
          providerThread: harness.providerThread,
          providerTurnId: ProviderTurnId.make("stale-turn"),
          message: {
            messageId: MessageId.make("stale-message"),
            text: "follow up",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.result);
      assert.equal(
        result._tag === "Failure" && result.failure._tag,
        "ProviderAdapterSteerRunUnsupportedError",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("normalizes skill sigils and sends enabled instructions once on steer only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "codex-steer-" });
      const skillsRoot = `${root}/skills`;
      const skill = (name: string, enabled = true) => ({
        name,
        enabled,
        path: `${skillsRoot}/${name}/SKILL.md`,
        scope: "user",
        description: name,
      });
      const skills = [skill("ship"), skill("disabled", false), skill("notes"), skill("review")];
      for (const entry of skills) {
        yield* fs.makeDirectory(`${skillsRoot}/${entry.name}`, { recursive: true });
        yield* fs.writeFileString(entry.path, `Instructions for ${entry.name}`);
      }
      const request =
        'then £ship it with $ship, $disabled and $unknown.\n\n<t3_context version="1">\n$notes\n</t3_context>';
      const text = "History: $review\n" + request;
      const nativeThreadId = "skill-sigil-thread";
      const nativeTurnId = "skill-sigil-turn";
      const transcript = makeCodexReplayTranscript({
        scenario: "skill-sigil-canonicalized",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId,
            prompt: "€review do it",
            sentPrompt: "$review do it",
          }),
          {
            type: "expect_outbound",
            label: "skills",
            frame: { id: 4, method: "skills/list", params: { cwds: ["/workspace"] } },
          },
          {
            type: "emit_inbound",
            label: "skills",
            frame: { id: 4, result: { data: [{ cwd: "/workspace", errors: [], skills }] } },
          },
          {
            type: "expect_outbound",
            label: "turn/steer",
            frame: {
              id: 5,
              method: "turn/steer",
              params: {
                clientUserMessageId: "message-skill-sigil-steer",
                expectedTurnId: nativeTurnId,
                input: [
                  { type: "text", text: text.replace("£", "$") },
                  {
                    type: "text",
                    text: `<skill>\n<name>ship</name>\n<path>${skillsRoot}/ship/SKILL.md</path>\nInstructions for ship\n</skill>`,
                  },
                ],
                threadId: nativeThreadId,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/steer",
            frame: { id: 5, result: { turnId: nativeTurnId } },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        undefined,
        undefined,
        undefined,
        { environment: { CODEX_HOME: root } },
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("skill-sigil-attempt"),
        text: "€review do it",
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: turnInput.runId,
        providerThread: harness.providerThread,
        providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeTurnId,
        }),
        message: {
          ...turnInput.message,
          messageId: MessageId.make("message-skill-sigil-steer"),
          text,
          requestLength: request.length,
        },
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect(
    "steerSkills ignores code/quotes, skips skills already in the turn, caps huge skills, and times out slow skills/list",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "codex-steer-guards-" });
        const skills = [
          {
            name: "review",
            enabled: true,
            path: `${root}/review/SKILL.md`,
            scope: "user",
            description: "review",
          },
          {
            name: "huge",
            enabled: true,
            path: `${root}/huge/SKILL.md`,
            scope: "user",
            description: "huge",
          },
          {
            name: "slow",
            enabled: true,
            path: `${root}/slow/SKILL.md`,
            scope: "user",
            description: "slow",
          },
        ];
        yield* fs.makeDirectory(`${root}/review`);
        yield* fs.writeFileString(`${root}/review/SKILL.md`, "Review instructions");
        yield* fs.makeDirectory(`${root}/huge`);
        yield* fs.writeFileString(`${root}/huge/SKILL.md`, "x".repeat(200 * 1024));
        yield* fs.makeDirectory(`${root}/slow`);
        yield* fs.writeFileString(`${root}/slow/SKILL.md`, "Slow instructions");

        const nativeThreadId = "steer-guards-thread";
        const nativeTurnId = "steer-guards-turn";
        const codeAndQuotes =
          'Look at `echo $huge ok`, "$huge in quotes", and:\n```sh\necho $huge fence\n```\nAlso re-run $review.';
        const hugeSteer = "Apply $huge now";
        const slowSteer = "Apply $slow now";

        const transcript = makeCodexReplayTranscript({
          scenario: "steer-skills-guards",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt: "Start with $review",
              sentPrompt: "Start with $review",
            }),
            // Steer 1: $huge is only inside code/quotes and $review was already in turn start ->
            // no skills/list call at all; straight to turn/steer with only the user text.
            {
              type: "expect_outbound",
              label: "turn/steer-1",
              frame: {
                id: 4,
                method: "turn/steer",
                params: {
                  clientUserMessageId: "steer-1",
                  expectedTurnId: nativeTurnId,
                  input: [{ type: "text", text: codeAndQuotes }],
                  threadId: nativeThreadId,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/steer-1",
              frame: { id: 4, result: { turnId: nativeTurnId } },
            },
            // Steer 2: $huge (200 KB) must not inline 200 KB into the steer payload.
            {
              type: "expect_outbound",
              label: "skills-2",
              frame: { id: 5, method: "skills/list", params: { cwds: ["/workspace"] } },
            },
            {
              type: "emit_inbound",
              label: "skills-2",
              frame: { id: 5, result: { data: [{ cwd: "/workspace", errors: [], skills }] } },
            },
            {
              type: "expect_outbound",
              label: "turn/steer-2",
              frame: {
                id: 6,
                method: "turn/steer",
                params: {
                  clientUserMessageId: "steer-2",
                  expectedTurnId: nativeTurnId,
                  input: [
                    { type: "text", text: hugeSteer },
                    {
                      type: "text",
                      text: `<skill>\n<name>huge</name>\n<path>${root}/huge/SKILL.md</path>\nSkill instructions are too large to inline; read the file at the path above if needed.\n</skill>`,
                    },
                  ],
                  threadId: nativeThreadId,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/steer-2",
              frame: { id: 6, result: { turnId: nativeTurnId } },
            },
            // Steer 3: skills/list never replies -> times out quickly and turn/steer still completes.
            {
              type: "expect_outbound",
              label: "skills-3",
              frame: { id: 7, method: "skills/list", params: { cwds: ["/workspace"] } },
            },
            {
              type: "expect_outbound",
              label: "turn/steer-3",
              frame: {
                id: 8,
                method: "turn/steer",
                params: {
                  clientUserMessageId: "steer-3",
                  expectedTurnId: nativeTurnId,
                  input: [{ type: "text", text: slowSteer }],
                  threadId: nativeThreadId,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/steer-3",
              frame: { id: 8, result: { turnId: nativeTurnId } },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("steer-guards-attempt"),
          text: "Start with $review",
        });
        yield* harness.runtime.startTurn(turnInput);
        const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeTurnId,
        });
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: turnInput.runId,
          providerThread: harness.providerThread,
          providerTurnId,
          message: {
            ...turnInput.message,
            messageId: MessageId.make("steer-1"),
            text: codeAndQuotes,
          },
        });
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: turnInput.runId,
          providerThread: harness.providerThread,
          providerTurnId,
          message: {
            ...turnInput.message,
            messageId: MessageId.make("steer-2"),
            text: hugeSteer,
          },
        });
        const third = yield* harness.runtime
          .steerTurn({
            threadId: harness.threadId,
            runId: turnInput.runId,
            providerThread: harness.providerThread,
            providerTurnId,
            message: {
              ...turnInput.message,
              messageId: MessageId.make("steer-3"),
              text: slowSteer,
            },
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(third);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each([
    { codex: "records it", recorded: true, rejected: false, end: "completed" },
    {
      codex: "records it only on the terminal",
      recorded: true,
      rejected: false,
      end: "interrupted",
    },
    { codex: "records it without client ids", recorded: true, rejected: false, end: "completed" },
    { codex: "drops it without a Stop", recorded: false, rejected: false, end: "completed" },
    { codex: "drops it on Stop", recorded: false, rejected: false, end: "interrupted" },
    { codex: "rejects it", recorded: false, rejected: true, end: "completed" },
  ] as const)("a steer stays pending until Codex records it: Codex $codex", (scenario) =>
    Effect.gen(function* () {
      const nativeThreadId = `steer-delivery-thread-${scenario.end}-${scenario.recorded}`;
      const nativeTurnId = `steer-delivery-turn-${scenario.end}-${scenario.recorded}`;
      const steerMessageId = MessageId.make("message-steer-delivery");
      const legacy = scenario.codex === "records it without client ids";
      const terminalOnly = scenario.codex === "records it only on the terminal";
      const steerItem = {
        type: "userMessage",
        id: "steer-delivery-item",
        clientId: legacy ? null : steerMessageId,
        content: [{ type: "text", text: "Use the smaller change.", text_elements: [] }],
      };
      const started = yield* Deferred.make<ProviderTurnId>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `steer-delivery-${scenario.end}-${scenario.recorded}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." }),
            {
              type: "expect_outbound",
              label: "turn/steer",
              frame: {
                id: 4,
                method: "turn/steer",
                params: {
                  threadId: nativeThreadId,
                  clientUserMessageId: steerMessageId,
                  expectedTurnId: nativeTurnId,
                  input: [{ type: "text", text: "Use the smaller change." }],
                },
              },
            },
            // Codex can record a steer before it answers the request.
            // The untagged root prompt can arrive after the steer request.
            ...(["item/started", "item/completed"] as const).map((method) => ({
              type: "emit_inbound" as const,
              label: method,
              frame: {
                method,
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: {
                    ...steerItem,
                    id: "root-item",
                    clientId: null,
                    content: [{ type: "text", text: "Work.", text_elements: [] }],
                  },
                },
              },
            })),
            ...(scenario.recorded && !terminalOnly
              ? (["item/started", "item/completed"] as const).map((method) => ({
                  type: "emit_inbound" as const,
                  label: method,
                  frame: {
                    method,
                    params: { threadId: nativeThreadId, turnId: nativeTurnId, item: steerItem },
                  },
                }))
              : []),
            {
              type: "emit_inbound",
              frame: scenario.rejected
                ? { id: 4, error: { code: -32600, message: "no active turn to steer" } }
                : { id: 4, result: { turnId: nativeTurnId } },
            },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: {
                    ...makeCodexReplayTurn({ id: nativeTurnId, status: scenario.end }),
                    ...(terminalOnly ? { items: [steerItem] } : {}),
                  },
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "provider_turn.updated" &&
          event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId
            ? Deferred.succeed(started, event.providerTurn.id)
            : Effect.void,
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make(`steer-delivery-${scenario.end}-${scenario.recorded}`),
        text: "Work.",
      });
      yield* harness.runtime.startTurn(turnInput);
      const providerTurnId = yield* Deferred.await(started);
      const steered = yield* harness.runtime
        .steerTurn({
          ...turnInput,
          providerTurnId,
          message: {
            ...turnInput.message,
            messageId: steerMessageId,
            text: "Use the smaller change.",
          },
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(steered), scenario.rejected);
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, scenario.end);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "steer.updated"
            ? [
                {
                  messageId: event.messageId,
                  status: event.status,
                  runId: event.runId,
                  ...(event.unconfirmed ? { unconfirmed: true } : {}),
                  ...(event.atPromptStart ? { atPromptStart: true } : {}),
                },
              ]
            : [],
        ),
        [
          { messageId: steerMessageId, status: "pending", runId: turnInput.runId },
          // Still pending at the end means unread: the orchestrator cancels or resends it.
          ...(scenario.rejected || scenario.recorded
            ? [
                {
                  messageId: steerMessageId,
                  status: "completed",
                  runId: turnInput.runId,
                  ...(scenario.rejected || legacy ? { unconfirmed: true } : {}),
                  ...(scenario.recorded && !legacy && !terminalOnly ? { atPromptStart: true } : {}),
                },
              ]
            : []),
        ],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  const assistantMessages = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
    events.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "message.updated" }> =>
        event.type === "message.updated" && event.message.role === "assistant",
    );
  const assistantTurnItems = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
    events.flatMap((event) =>
      event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
        ? [event.turnItem]
        : [],
    );

  it.effect("closes the answer a steer cut off before the answer to the steer", () =>
    Effect.gen(function* () {
      const ids = { threadId: "steer-cuts-answer", turnId: "steer-cuts-answer-turn" };
      const steerMessageId = MessageId.make("message-steer-cuts-answer");
      const started = yield* Deferred.make<ProviderTurnId>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "steer-cuts-answer",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: ids.threadId,
              nativeTurnId: ids.turnId,
              prompt: "Work.",
            }),
            // Codex drops a reply it is writing when a steer arrives, without completing it.
            ...answerFrames(ids, "cut-off", [
              ["item/started", ""],
              ["item/agentMessage/delta", "Done."],
            ]),
            {
              type: "expect_outbound",
              label: "turn/steer",
              frame: {
                id: 4,
                method: "turn/steer",
                params: {
                  threadId: ids.threadId,
                  clientUserMessageId: steerMessageId,
                  expectedTurnId: ids.turnId,
                  input: [{ type: "text", text: "Also this." }],
                },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: { turnId: ids.turnId } } },
            ...(["item/started", "item/completed"] as const).map((method) => ({
              type: "emit_inbound" as const,
              label: method,
              frame: {
                method,
                params: {
                  ...ids,
                  item: {
                    type: "userMessage",
                    id: "steer-item",
                    clientId: steerMessageId,
                    content: [{ type: "text", text: "Also this.", text_elements: [] }],
                  },
                },
              },
            })),
            ...answerFrames(ids, "to-steer", [
              ["item/started", ""],
              ["item/agentMessage/delta", "Done."],
            ]),
            ...answerFrames(ids, "to-steer", [["item/completed", "Done."]]).map((entry) => ({
              ...entry,
              afterMs: 100,
            })),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: ids.threadId,
                  turn: makeCodexReplayTurn({ id: ids.turnId, status: "completed" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "provider_turn.updated"
            ? Deferred.succeed(started, event.providerTurn.id)
            : Effect.void,
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("steer-cuts-answer"),
        text: "Work.",
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* harness.runtime.steerTurn({
        ...turnInput,
        providerTurnId: yield* Deferred.await(started),
        message: { ...turnInput.message, messageId: steerMessageId, text: "Also this." },
      });
      yield* awaitUntil(
        () =>
          harness.events.some(
            (event) => event.type === "steer.updated" && event.status === "completed",
          ),
        "the steer",
      );
      yield* TestClock.adjust("50 millis");
      yield* awaitUntil(() => assistantTurnItems(harness.events).length > 1, "the second answer");
      yield* TestClock.adjust("50 millis");
      yield* harness.firstTerminal;
      // The answer to the steer shows while it is written, even with the same words.
      assert.deepEqual(
        assistantTurnItems(harness.events).map((item) => [
          item.nativeItemRef?.nativeId,
          item.text,
          item.status,
        ]),
        [
          ["cut-off", "Done.", "completed"],
          ["to-steer", "Done.", "running"],
          ["to-steer", "Done.", "completed"],
        ],
      );
      assert.equal(assistantMessages(harness.events).length, 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect(
    "times Codex responses until their moderation report, end-to-end once reasoning hides",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const nativeThreadId = "generation-thread";
          const nativeTurnId = "generation-turn";
          const usage = (output: number, reasoning: number) => ({
            totalTokens: 1_000 + output,
            inputTokens: 1_000,
            cachedInputTokens: 0,
            outputTokens: output,
            reasoningOutputTokens: reasoning,
          });
          const command = (status: "inProgress" | "completed") => ({
            type: "commandExecution",
            id: "generation-command",
            command: "pnpm test",
            cwd: "/workspace",
            status,
            commandActions: [{ type: "unknown", command: "pnpm test" }],
            aggregatedOutput: status === "completed" ? "ok\n" : null,
            exitCode: status === "completed" ? 0 : null,
            durationMs: status === "completed" ? 4_950 : null,
          });
          // Each notification arrives this many ms after the turn started.
          const timeline: Array<readonly [number, string, Record<string, unknown>]> = [
            // Response 1 streams its message, so it is timed from the first output.
            [
              1_000,
              "item/started",
              { item: { type: "agentMessage", id: "message-1", text: "" }, startedAtMs: 1_000 },
            ],
            [1_100, "item/agentMessage/delta", { itemId: "message-1", delta: "Running tests" }],
            [3_000, "turn/moderationMetadata", { metadata: {} }],
            [3_050, "item/started", { item: command("inProgress"), startedAtMs: 3_050 }],
            [8_000, "item/completed", { item: command("completed"), completedAtMs: 8_000 }],
            // Codex reports usage once the tool ran; the next request leaves now.
            [
              8_100,
              "thread/tokenUsage/updated",
              {
                tokenUsage: { total: usage(200, 0), last: usage(200, 0), modelContextWindow: null },
              },
            ],
            // Response 2 reasoned out of sight before its first visible text.
            [
              12_100,
              "item/started",
              {
                item: { type: "reasoning", id: "reasoning-2", summary: [], content: [] },
                startedAtMs: 12_100,
              },
            ],
            [
              12_150,
              "item/reasoning/summaryTextDelta",
              { itemId: "reasoning-2", summaryIndex: 0, delta: "A summary" },
            ],
            [
              12_200,
              "item/started",
              { item: { type: "agentMessage", id: "message-2", text: "" }, startedAtMs: 12_200 },
            ],
            [12_300, "item/agentMessage/delta", { itemId: "message-2", delta: "All green" }],
            [14_100, "turn/moderationMetadata", { metadata: {} }],
            [
              14_200,
              "thread/tokenUsage/updated",
              {
                tokenUsage: {
                  total: usage(800, 400),
                  last: usage(600, 400),
                  modelContextWindow: null,
                },
              },
            ],
            // A repeated report is not another response.
            [
              14_300,
              "thread/tokenUsage/updated",
              {
                tokenUsage: {
                  total: usage(800, 400),
                  last: usage(600, 400),
                  modelContextWindow: null,
                },
              },
            ],
          ];
          const transcript = makeCodexReplayTranscript({
            scenario: "generation-rate",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Run the tests" }),
              ...timeline.map(
                ([, method, params]) =>
                  ({
                    type: "emit_inbound",
                    label: method,
                    frame: {
                      method,
                      params: { threadId: nativeThreadId, turnId: nativeTurnId, ...params },
                    },
                  }) as const,
              ),
              {
                type: "emit_inbound",
                label: "complete",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          });
          // Set the clock to each timed frame's arrival just before its handler runs.
          const pending = [...timeline];
          const harness = yield* makeCodexReplayHarness(
            transcript,
            undefined,
            undefined,
            undefined,
            (method) => {
              const next = pending[0];
              if (next === undefined || next[1] !== method) return Effect.void;
              pending.shift();
              return TestClock.setTime(next[0]);
            },
          );
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("generation-attempt"),
              text: "Run the tests",
            }),
          );
          yield* harness.firstTerminal;
          const generations = harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.generation
              ? [event.providerTurn.generation]
              : [],
          );
          assert.deepInclude(generations[0], {
            basis: "decode",
            outputTokens: 200,
            generatingMs: 2_000,
            replies: 1,
          });
          assert.deepEqual(generations.at(-1), {
            basis: "end-to-end",
            // Response 1 from the turn start (0 s) to 3 s, response 2 from 8.1 s to 14.1 s.
            outputTokens: 800,
            generatingMs: 9_000,
            replies: 2,
            totalOutputTokens: 800,
            lastReply: {
              outputTokens: 600,
              generatingMs: 6_000,
              endedAt: DateTime.formatIso(DateTime.makeUnsafe(14_100)),
            },
            updatedAt: DateTime.formatIso(DateTime.makeUnsafe(14_100)),
          });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each(["streamed", "snapshot only"] as const)(
    "keeps one actionable Codex question after a reconnect (%s)",
    (mode) =>
      Effect.gen(function* () {
        const nativeThreadId = "question-thread";
        const nativeTurnId = "question-turn";
        const prompt = "Ask a question.";
        const item = {
          type: "agentMessage",
          id: "question",
          text: "Which package?",
          delivery: "async",
          questions: [{ title: "Which package?" }],
        };
        const emit = (method: string, params: object) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, ...params } },
        });
        const completed = emit("item/completed", { item, completedAtMs: 1782622441000 });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "reconnected-question",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              ...(mode === "streamed"
                ? [
                    emit("item/started", {
                      item: { ...item, text: "" },
                      startedAtMs: 1782622440500,
                    }),
                    emit("item/agentMessage/delta", { itemId: item.id, delta: "Which pack" }),
                    completed,
                    completed,
                    emit("item/agentMessage/delta", { itemId: item.id, delta: "age?" }),
                  ]
                : []),
              emit("turn/completed", {
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  itemsView: "full",
                  items: [item],
                },
              }),
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("question-attempt"),
            text: prompt,
          }),
        );
        yield* harness.firstTerminal;
        assert.isEmpty(assistantMessages(harness.events));
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "runtime_request.updated" ? [event.runtimeRequest.status] : [],
          ),
          ["pending"],
        );
        const rows = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        assert.equal(rows.at(-1)?.type, "user_input_request");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("keeps an asynchronous Codex question actionable after the turn completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "async-question-thread";
        const nativeTurnId = "async-question-turn";
        const usage = {
          totalTokens: 15,
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 5,
          reasoningOutputTokens: 1,
        };
        const transcript = makeCodexReplayTranscript({
          scenario: "async-question-and-billed-usage",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt: "Continue while I decide.",
            }),
            {
              type: "emit_inbound",
              label: "question",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: {
                    type: "agentMessage",
                    id: "async-question-item",
                    text: "Which branch?",
                    delivery: "async",
                    questions: [{ title: "Which branch?", options: ["main", "dev"] }],
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "usage",
              frame: {
                method: "thread/tokenUsage/updated",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "complete",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("async-question-attempt"),
            text: "Continue while I decide.",
          }),
        );
        yield* harness.firstTerminal;
        const requests = harness.events.flatMap((event) =>
          event.type === "runtime_request.updated" ? [event.runtimeRequest] : [],
        );
        assert.lengthOf(requests, 1);
        assert.equal(requests[0]?.status, "pending");
        assert.deepEqual(requests[0]?.responseCapability, { type: "message" });
        const questionItem = harness.events.find(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
        );
        assert.equal(questionItem?.type, "turn_item.updated");
        if (
          questionItem?.type === "turn_item.updated" &&
          questionItem.turnItem.type === "user_input_request"
        ) {
          assert.deepEqual(
            questionItem.turnItem.questions[0]?.options.map((option) => option.label),
            ["main", "dev"],
          );
          assert.equal(questionItem.turnItem.responseMode, "message");
        }
        const questionNode = harness.events.find(
          (event) => event.type === "node.updated" && event.node.id === requests[0]?.nodeId,
        );
        assert.equal(
          questionNode?.type === "node.updated" && questionNode.node.countsForRun,
          false,
        );
        const contextReport = harness.events.find(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.tokenUsage !== undefined,
        );
        assert.equal(contextReport?.type, "provider_turn.updated");
        if (contextReport?.type === "provider_turn.updated") {
          assert.equal(
            contextReport.providerTurn.runAttemptId,
            RunAttemptId.make("async-question-attempt"),
          );
          assert.equal(contextReport.providerTurn.providerThreadId, harness.providerThread.id);
          assert.equal(contextReport.providerTurn.tokenUsage?.usedTokens, 15);
          assert.equal(contextReport.providerTurn.tokenUsage?.maxTokens, 200_000);
        }
        const completed = harness.events.find(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        assert.equal(completed?.type, "provider_turn.updated");
        if (completed?.type === "provider_turn.updated") {
          assert.deepEqual(completed.providerTurn.turnTokenUsage, {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 10,
            cachedInputTokens: 2,
            outputTokens: 5,
            reasoningTokens: 1,
          });
        }
        assert.isEmpty(assistantMessages(harness.events));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const requestedPermissions = { network: { enabled: true }, fileSystem: { read: ["/workspace"] } };
  it.effect.each([
    {
      kind: "command",
      method: "item/commandExecution/requestApproval",
      params: { command: "rm -f old.log", availableDecisions: ["accept", "cancel"] },
      result: { decision: "accept" },
    },
    {
      kind: "network command",
      method: "item/commandExecution/requestApproval",
      params: { networkApprovalContext: { host: "example.test", protocol: "https" } },
      result: { decision: "accept" },
    },
    {
      kind: "file change",
      method: "item/fileChange/requestApproval",
      params: {},
      result: { decision: "accept" },
    },
    {
      kind: "permissions",
      method: "item/permissions/requestApproval",
      params: { cwd: "/workspace", permissions: requestedPermissions },
      result: { permissions: requestedPermissions, scope: "turn" },
    },
  ])(
    "answers a $kind approval in full access without creating a request",
    ({ method, params, result }) =>
      Effect.gen(function* () {
        const threadId = "approval-thread";
        const turnId = "approval-turn";
        const prompt = "Clean up.";
        const pending = yield* Deferred.make<OrchestrationV2RuntimeRequest>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "full-access-approval",
            entries: [
              ...codexReplayPreamble({ nativeThreadId: threadId, nativeTurnId: turnId, prompt }),
              {
                type: "emit_inbound",
                frame: {
                  id: 100,
                  method,
                  params: {
                    threadId,
                    turnId,
                    itemId: "item",
                    startedAtMs: 1782622441000,
                    ...params,
                  },
                },
              },
              { type: "expect_outbound", frame: { id: 100, result } },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId,
                    turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "runtime_request.updated"
              ? Deferred.succeed(pending, event.runtimeRequest)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("approval-attempt"),
            text: prompt,
          }),
        );
        const request = yield* Effect.raceFirst(
          Deferred.await(pending),
          harness.firstTerminal.pipe(Effect.as(undefined)),
        );
        assert.isUndefined(request, "Full access emitted a runtime request");
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
        assert.isEmpty(
          harness.events.filter(
            (event) =>
              (event.type === "node.updated" && event.node.kind === "approval_request") ||
              (event.type === "turn_item.updated" && event.turnItem.type === "approval_request"),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("stops asking for commands the user allowed for the session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "session-approval-thread";
        const turnIds = [
          "session-approval-turn-1",
          "session-approval-turn-2",
          "session-approval-turn-3",
        ];
        const turnPolicies = {
          "approval-required": {
            approvalPolicy: "untrusted",
            approvalsReviewer: "user",
            sandboxPolicy: { type: "readOnly" },
          },
          "full-access": {
            approvalPolicy: "never",
            approvalsReviewer: "user",
            sandboxPolicy: { type: "dangerFullAccess" },
          },
        } as const;
        const turnModes = ["approval-required", "full-access", "approval-required"] as const;
        const turnText = (index: number) => `Review round ${index + 1}.`;
        const startTurn = (index: number): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
          {
            type: "expect_outbound",
            label: `turn ${index + 1} turn/start`,
            frame: {
              id: 3 + index,
              method: "turn/start",
              params: {
                threadId: nativeThreadId,
                input: [{ type: "text", text: turnText(index) }],
                cwd: "/workspace",
                model: "gpt-5.4",
                ...turnPolicies[turnModes[index]!],
              },
            },
          },
          {
            type: "emit_inbound",
            label: `turn ${index + 1} turn/start`,
            frame: {
              id: 3 + index,
              result: { turn: makeCodexReplayTurn({ id: turnIds[index]!, status: "inProgress" }) },
            },
          },
          turnEvent("turn/started", turnIds[index]!),
        ];
        const approval = (input: {
          readonly id: number;
          readonly turnId: string;
          readonly kind: "commandExecution" | "fileChange";
          readonly itemId: string;
          readonly decision: string;
        }): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
          {
            type: "emit_inbound",
            label: `${input.itemId} approval`,
            frame: {
              id: input.id,
              method: `item/${input.kind}/requestApproval`,
              params: {
                threadId: nativeThreadId,
                turnId: input.turnId,
                itemId: input.itemId,
                startedAtMs: 1782622441000,
                ...(input.kind === "commandExecution" ? { command: `cat ${input.itemId}` } : {}),
              },
            },
          },
          {
            type: "expect_outbound",
            label: `${input.itemId} decision`,
            frame: { id: input.id, result: { decision: input.decision } },
          },
        ];
        const turnEvent = (
          method: "turn/started" | "turn/completed",
          turnId: string,
        ): CodexReplay.CodexAppServerReplayEntry => ({
          type: "emit_inbound",
          label: `${turnId} ${method}`,
          frame: {
            method,
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({
                id: turnId,
                status: method === "turn/started" ? "inProgress" : "completed",
              }),
            },
          },
        });
        const [patchRequest, patchDecision] = approval({
          id: 102,
          turnId: turnIds[0]!,
          kind: "fileChange",
          itemId: "first-patch",
          decision: "acceptForSession",
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-session-approvals",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: turnIds[0]!,
              prompt: turnText(0),
            }).slice(0, -3),
            ...startTurn(0),
            ...approval({
              id: 100,
              turnId: turnIds[0]!,
              kind: "commandExecution",
              itemId: "first-command",
              decision: "acceptForSession",
            }),
            // Only commands were allowed, so a file change still asks. The user
            // answers it after the turn ended and the mode changed.
            patchRequest!,
            // Answered without asking: Codex alone would ask for every new command.
            ...approval({
              id: 101,
              turnId: turnIds[0]!,
              kind: "commandExecution",
              itemId: "second-command",
              decision: "acceptForSession",
            }),
            turnEvent("turn/completed", turnIds[0]!),
            ...startTurn(1),
            patchDecision!,
            turnEvent("turn/completed", turnIds[1]!),
            ...startTurn(2),
            // Back in the first mode, neither allowance comes back.
            ...approval({
              id: 103,
              turnId: turnIds[2]!,
              kind: "commandExecution",
              itemId: "third-command",
              decision: "accept",
            }),
            ...approval({
              id: 104,
              turnId: turnIds[2]!,
              kind: "fileChange",
              itemId: "second-patch",
              decision: "accept",
            }),
            turnEvent("turn/completed", turnIds[2]!),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const requests = () => [
          ...new Map(
            harness.events.flatMap((event) =>
              event.type === "runtime_request.updated"
                ? [[event.runtimeRequest.id, event.runtimeRequest] as const]
                : [],
            ),
          ).values(),
        ];
        const answer = (
          count: number,
          kind: "command" | "file-change",
          decision: ProviderApprovalDecision,
        ) =>
          Effect.gen(function* () {
            yield* awaitUntil(() => requests().length === count, `approval request ${count}`);
            const request = requests()[count - 1]!;
            assert.equal(request.kind, kind);
            yield* harness.runtime.respondToRuntimeRequest({ requestId: request.id, decision });
          });

        const runTurn = (index: number) =>
          Effect.gen(function* () {
            yield* harness.runtime.startTurn({
              ...makeCodexTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make(`session-approvals-${index + 1}`),
                text: turnText(index),
              }),
              runOrdinal: index + 1,
              providerTurnOrdinal: index + 1,
              runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, runtimeMode: turnModes[index]! },
            });
          });

        yield* runTurn(0);
        yield* answer(1, "command", "acceptForSession");
        yield* awaitUntil(() => requests().length === 2, "file change request");
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "turn 1");
        yield* runTurn(1);
        yield* answer(2, "file-change", "acceptForSession");
        yield* awaitUntil(() => harness.terminalEvents().length === 2, "turn 2");
        yield* runTurn(2);
        yield* answer(3, "command", "accept");
        yield* answer(4, "file-change", "accept");
        yield* awaitUntil(() => harness.terminalEvents().length === 3, "turn 3");
        assert.lengthOf(requests(), 4);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect(
    "shows the complete Codex permission scope and asks again for a network destination in approval-required mode",
    () =>
      Effect.gen(function* () {
        const thread = "permission-scope-thread";
        const turn = "permission-scope-turn";
        const permissions = {
          network: { enabled: true },
          fileSystem: {
            entries: [
              { access: "read", path: { type: "path", path: "/workspace/private" } },
              { access: "write", path: { type: "glob_pattern", pattern: "/tmp/*.log" } },
              {
                access: "deny",
                path: { type: "special", value: { kind: "project_roots", subpath: "secrets" } },
              },
            ],
            globScanMaxDepth: 4,
          },
        } as const;
        const tooLarge = { fileSystem: { read: ["x".repeat(17_000)] } };
        const request = (
          id: number,
          method: string,
          itemId: string,
          extra: object,
          response: object,
        ) => [
          {
            type: "emit_inbound" as const,
            label: itemId,
            frame: {
              id,
              method,
              params: {
                threadId: thread,
                turnId: turn,
                itemId,
                startedAtMs: 1782622441000,
                ...extra,
              },
            },
          },
          {
            type: "expect_outbound" as const,
            label: `${itemId} response`,
            frame: { id, result: response },
          },
        ];
        const transcript = makeCodexReplayTranscript({
          scenario: "permission-scope",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: thread,
              nativeTurnId: turn,
              prompt: "work",
              turnPolicy: { approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly" } },
            }),
            ...request(
              101,
              "item/commandExecution/requestApproval",
              "command",
              { command: "rm -f old.log" },
              { decision: "acceptForSession" },
            ),
            ...request(
              102,
              "item/commandExecution/requestApproval",
              "network",
              {
                command: "curl example.test",
                reason: "Connect",
                cwd: "/workspace",
                networkApprovalContext: { host: "example.test", protocol: "https" },
              },
              { decision: "acceptForSession" },
            ),
            ...request(
              103,
              "item/commandExecution/requestApproval",
              "auto-command",
              { command: "echo again" },
              { decision: "acceptForSession" },
            ),
            ...request(
              109,
              "item/commandExecution/requestApproval",
              "newer-kind",
              { command: "echo newer", kind: "somethingNewer" },
              { decision: "accept" },
            ),
            ...request(
              111,
              "item/commandExecution/requestApproval",
              "newer-kind-always",
              { command: "echo another", kind: "somethingNewer" },
              { decision: "accept" },
            ),
            ...request(
              110,
              "item/commandExecution/requestApproval",
              "newer-kind-two",
              { command: "echo newer again", kind: "somethingNewer" },
              { decision: "decline" },
            ),
            ...request(
              106,
              "item/commandExecution/requestApproval",
              "network-two",
              { networkApprovalContext: { host: "other.test", protocol: "http" } },
              { decision: "decline" },
            ),
            ...request(
              107,
              "item/commandExecution/requestApproval",
              "network-rule",
              { proposedNetworkPolicyAmendments: [{ action: "allow", host: "rules.test" }] },
              { decision: "accept" },
            ),
            ...request(
              108,
              "item/commandExecution/requestApproval",
              "oversized-network",
              { networkApprovalContext: { host: "x".repeat(17_000), protocol: "https" } },
              { decision: "decline" },
            ),
            ...request(
              104,
              "item/permissions/requestApproval",
              "permissions",
              { cwd: "/workspace", reason: null, permissions },
              { permissions, scope: "session" },
            ),
            ...request(
              105,
              "item/permissions/requestApproval",
              "oversized",
              { cwd: "/workspace", reason: null, permissions: tooLarge },
              { permissions: {}, scope: "turn" },
            ),
            {
              type: "emit_inbound",
              label: "done",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: thread,
                  turn: makeCodexReplayTurn({ id: turn, status: "completed" }),
                },
              },
            },
          ],
        });
        const requests = yield* Queue.unbounded<RuntimeRequestId>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? Queue.offer(requests, event.runtimeRequest.id)
            : Effect.void,
        );
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("permission-scope"),
            text: "work",
          }),
          runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, runtimeMode: "approval-required" },
        });
        const nextApproval = Effect.gen(function* () {
          const requestId = yield* Queue.take(requests);
          const item = harness.events.find(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "approval_request" &&
              event.turnItem.requestId === requestId,
          );
          if (item?.type !== "turn_item.updated" || item.turnItem.type !== "approval_request")
            return yield* Effect.die("Missing approval item");
          return { requestId, item: item.turnItem };
        });
        const command = yield* nextApproval;
        assert.include(command.item.prompt ?? "", "rm -f old.log");
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: command.requestId,
          decision: "acceptForSession",
        });
        const network = yield* nextApproval;
        assert.include(network.item.prompt ?? "", '"host": "example.test"');
        assert.include(network.item.prompt ?? "", '"protocol": "https"');
        assert.include(network.item.prompt ?? "", "curl example.test");
        assert.include(network.item.prompt ?? "", "Connect");
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: network.requestId,
          decision: "acceptForSession",
        });
        // A kind of command this version does not know asks every time.
        for (const [prompt, decision] of [
          ["echo newer", "acceptForSession"],
          ["echo another", "acceptAlways"],
          ["echo newer again", "decline"],
        ] as const) {
          const newer = yield* nextApproval;
          assert.include(newer.item.prompt ?? "", prompt);
          assert.deepEqual(
            newer.item.options?.map((option) => option.decision),
            ["accept", "decline"],
          );
          yield* harness.runtime.respondToRuntimeRequest({ requestId: newer.requestId, decision });
        }
        const otherNetwork = yield* nextApproval;
        assert.include(otherNetwork.item.prompt ?? "", '"host": "other.test"');
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: otherNetwork.requestId,
          decision: "decline",
        });
        const rule = yield* nextApproval;
        assert.include(rule.item.prompt ?? "", "rules.test");
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: rule.requestId,
          decision: "accept",
        });
        const oversizedNetwork = yield* nextApproval;
        assert.deepEqual(oversizedNetwork.item.options, [{ decision: "decline", label: "Deny" }]);
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: oversizedNetwork.requestId,
          decision: "accept",
        });
        const profile = yield* nextApproval;
        assert.equal(profile.item.requestKind, "file-change");
        for (const value of [
          "/workspace/private",
          "/tmp/*.log",
          "secrets",
          '"network"',
          '"enabled": true',
          '"access": "deny"',
          '"globScanMaxDepth": 4',
        ]) {
          assert.include(profile.item.prompt ?? "", value);
        }
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: profile.requestId,
          decision: "acceptForSession",
        });
        const oversized = yield* nextApproval;
        assert.include(oversized.item.prompt ?? "", "too large");
        assert.deepEqual(oversized.item.options, [{ decision: "decline", label: "Deny" }]);
        // A forged approval cannot grant a scope the card could not display.
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: oversized.requestId,
          decision: "accept",
        });
        yield* harness.firstTerminal;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each(["xhigh", null, undefined])(
    "caches native effort %s after an explicit UI turn",
    (configured) =>
      Effect.gen(function* () {
        const nativeThreadId = "cached-effort-thread";
        const completed = yield* Effect.forEach([0, 1, 2], () => Deferred.make<void>());
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused",
          prompt: "unused",
        });
        const entries = preamble.slice(0, 5);
        let previousContext: string | undefined;
        for (const index of [0, 1, 2]) {
          if (index === 1) {
            entries.push(
              {
                type: "expect_outbound",
                label: "native config",
                frame: { id: 4, method: "config/read", params: { cwd: "/second-workspace" } },
              },
              {
                type: "emit_inbound",
                label: "native config",
                frame: {
                  id: 4,
                  result: {
                    config: configured === undefined ? {} : { model_reasoning_effort: configured },
                    origins: {},
                  },
                },
              },
            );
          }
          const nativeTurnId = `effort-turn-${index}`;
          const turnEntries = codexReplayPreamble({
            nativeThreadId,
            nativeTurnId,
            prompt: `work ${index}`,
          });
          const requestId = index === 0 ? 3 : index + 4;
          const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
            nativeThreadId,
            codexInput: [{ type: "text", text: `work ${index}` }],
            runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, cwd: "/second-workspace" },
            modelSelection:
              index === 0
                ? {
                    ...CODEX_TEST_MODEL_SELECTION,
                    options: [{ id: "reasoningEffort", value: "high" }],
                  }
                : CODEX_TEST_MODEL_SELECTION,
            hasT3Mcp: true,
            // The thread opened before the tools did, so Codex tells it about permissions itself.
            withoutPermissionsText: false,
            configuredReasoningEffort: configured,
          });
          const { additionalContext, ...paramsWithoutContext } = params;
          const currentContext = JSON.stringify(additionalContext);
          const wireParams = previousContext === currentContext ? paramsWithoutContext : params;
          previousContext = currentContext;
          entries.push(
            {
              type: "expect_outbound",
              label: "effort turn",
              frame: { id: requestId, method: "turn/start", params: wireParams },
            },
            ...turnEntries.slice(6, 7).map((entry) => withReplayRequestId(entry, requestId)),
            ...turnEntries.slice(7),
            {
              type: "emit_inbound",
              label: "done",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          );
        }
        let terminalCount = 0;
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: "cached-native-effort", entries }),
          (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(completed[terminalCount++]!, undefined)
              : Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test"),
          threadId: harness.threadId,
          providerSessionId: "effort-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test",
          browserToolsAvailable: true,
        });
        for (const index of [0, 1, 2]) {
          yield* harness.runtime.startTurn({
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`effort-attempt-${index}`),
              text: `work ${index}`,
            }),
            modelSelection:
              index === 0
                ? {
                    ...CODEX_TEST_MODEL_SELECTION,
                    options: [{ id: "reasoningEffort", value: "high" }],
                  }
                : CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, cwd: "/second-workspace" },
            runOrdinal: index + 1,
            providerTurnOrdinal: index + 1,
          });
          yield* Deferred.await(completed[index]!);
        }
        assert.deepEqual(requests, [
          "initialize",
          "config/read",
          "thread/start",
          "turn/start",
          "config/read",
          "turn/start",
          "turn/start",
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each([
    { explicit: false, isSubagent: false },
    { explicit: true, isSubagent: false },
    { explicit: false, isSubagent: true },
    { explicit: true, isSubagent: true },
  ])(
    "restores T3 context and its digest after compaction (explicit: $explicit, subagent: $isSubagent)",
    ({ explicit, isSubagent }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const nativeThreadId = "context-thread";
          const nativeTurnId = "context-turn";
          const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
            isSubagent,
            nativeThreadId,
            codexInput: [{ type: "text", text: "work" }],
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            hasT3Mcp: true,
            // The thread opened before the tools did, so Codex tells it about permissions itself.
            withoutPermissionsText: false,
          });
          const { additionalContext: _context, ...paramsWithoutContext } = params;
          assert.include(
            params.additionalContext?.t3_code_orchestration?.value ?? "",
            isSubagent ? "You are a subagent" : "delegate_task",
          );
          const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
          const transcript = makeCodexReplayTranscript({
            scenario: "restore-context",
            entries: [
              ...entries.slice(0, 5),
              {
                type: "expect_outbound",
                label: "context turn",
                frame: { id: 3, method: "turn/start", params },
              },
              ...entries.slice(6),
              {
                type: "emit_inbound" as const,
                label: "first turn completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
              ...(explicit
                ? [
                    {
                      type: "expect_outbound" as const,
                      label: "explicit compact",
                      frame: {
                        id: 4,
                        method: "thread/compact/start",
                        params: { threadId: nativeThreadId },
                      },
                    },
                    {
                      type: "emit_inbound" as const,
                      label: "explicit compact",
                      frame: { id: 4, result: {} },
                    },
                    {
                      type: "emit_inbound" as const,
                      label: "compact started",
                      frame: {
                        method: "turn/started",
                        params: {
                          threadId: nativeThreadId,
                          turn: makeCodexReplayTurn({
                            id: "explicit-compact-turn",
                            status: "inProgress",
                          }),
                        },
                      },
                    },
                  ]
                : [
                    {
                      type: "expect_outbound" as const,
                      label: "next turn",
                      frame: {
                        id: 4,
                        method: "turn/start",
                        params: paramsWithoutContext,
                      },
                    },
                    {
                      type: "emit_inbound" as const,
                      label: "next turn",
                      frame: {
                        id: 4,
                        result: {
                          turn: makeCodexReplayTurn({
                            id: "automatic-compact-turn",
                            status: "inProgress",
                          }),
                        },
                      },
                    },
                    {
                      type: "emit_inbound" as const,
                      label: "next turn started",
                      frame: {
                        method: "turn/started",
                        params: {
                          threadId: nativeThreadId,
                          turn: makeCodexReplayTurn({
                            id: "automatic-compact-turn",
                            status: "inProgress",
                          }),
                        },
                      },
                    },
                  ]),
              {
                type: "emit_inbound",
                label: "compacted",
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: nativeThreadId,
                    turnId: explicit ? "explicit-compact-turn" : "automatic-compact-turn",
                    item: { type: "contextCompaction", id: "compact-context" },
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "done",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({
                      id: explicit ? "explicit-compact-turn" : "automatic-compact-turn",
                      status: "completed",
                    }),
                  },
                },
              },
              {
                type: "expect_outbound",
                label: "restore context",
                frame: {
                  id: 5,
                  method: "thread/inject_items",
                  params: {
                    threadId: nativeThreadId,
                    items: Object.entries(params.additionalContext ?? {}).map(([key, entry]) => ({
                      type: "message",
                      role: "developer",
                      content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
                    })),
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "restored",
                frame: { id: 5, result: {} },
              },
            ],
          });
          const contextDigests: Array<string | undefined> = [];
          // Codex queues items injected mid-turn as pending input and samples again.
          const wireOrder: Array<string> = [];
          const restoreRequested = yield* Deferred.make<void>();
          const harness = yield* makeCodexReplayHarness(
            withReplayNativeConfig(transcript),
            (event) =>
              Effect.sync(() => {
                if (event.type === "provider_thread.updated")
                  contextDigests.push(
                    event.providerThread.nativeMetadata?.codexAdditionalContextDigest,
                  );
              }),
            (method) =>
              method === "thread/inject_items"
                ? Effect.sync(() => wireOrder.push(method)).pipe(
                    Effect.andThen(Deferred.succeed(restoreRequested, undefined)),
                  )
                : Effect.void,
            undefined,
            (method) =>
              Effect.sync(() => {
                if (method === "item/completed" || method === "turn/completed")
                  wireOrder.push(method);
              }),
          );
          yield* (yield* McpProviderSessions.McpProviderSessions).set({
            environmentId: EnvironmentId.make("test"),
            threadId: harness.threadId,
            providerSessionId: "context-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
            endpoint: "http://127.0.0.1:43123/mcp",
            authorizationHeader: "Bearer test",
            browserToolsAvailable: true,
          });
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              isSubagent,
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("context-attempt"),
              text: "work",
            }),
          );
          yield* harness.firstTerminal;
          assert.equal(harness.terminalEvents()[0]?.status, "completed");
          if (!explicit) {
            yield* harness.runtime.startTurn(
              makeCodexTestTurnInput({
                isSubagent,
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make("automatic-compact"),
                text: "work",
              }),
            );
            yield* harness.awaitTerminal(2);
          }
          if (!explicit) {
            yield* awaitUntil(() => contextDigests.length === 3, "restored context digest");
            assert.lengthOf(contextDigests, 3);
            assert.isDefined(contextDigests[0]);
            assert.isUndefined(
              contextDigests[1],
              "automatic compaction must persist invalidation before restoration",
            );
            assert.equal(contextDigests[2], contextDigests[0]);
          }
          if (explicit) {
            const delivered = harness.events.findLast(
              (event) => event.type === "provider_thread.updated",
            )?.providerThread;
            assert.isDefined(delivered?.nativeMetadata?.codexAdditionalContextDigest);
            if (!delivered) return yield* Effect.die("Missing delivered provider thread");
            yield* harness.runtime.compactThread!(
              makeCodexTestTurnInput({
                isSubagent,
                threadId: harness.threadId,
                providerThread: delivered,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make("explicit-context-compact"),
                text: "/compact",
              }),
            );
            yield* harness.awaitTerminal(2);
            const latestDigest = () =>
              harness.events.findLast((event) => event.type === "provider_thread.updated")
                ?.providerThread.nativeMetadata?.codexAdditionalContextDigest;
            yield* awaitUntil(() => latestDigest() !== undefined, "restored context digest");
            const restored = harness.events.findLast(
              (event) => event.type === "provider_thread.updated",
            )?.providerThread;
            assert.equal(
              restored?.nativeMetadata?.codexAdditionalContextDigest,
              delivered?.nativeMetadata?.codexAdditionalContextDigest,
            );
          }
          yield* Deferred.await(restoreRequested);
          assert.deepEqual(
            wireOrder.slice(-3),
            ["item/completed", "turn/completed", "thread/inject_items"],
            "restored T3 context while the compacting native turn was still running",
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  /**
   * Turn 1 delivers the T3 context, turn 2 compacts, and its turn/completed
   * starts the restore. Later turns run as the caller lays out the wire.
   */
  const makeCompactionRestoreScenario = Effect.fn(function* (input: {
    readonly scenario: string;
    readonly codexVersion?: string;
    readonly catalog?: string;
    readonly afterCompaction: (wire: {
      readonly params: Effect.Success<ReturnType<typeof CodexAdapterV2.buildCodexTurnStartParams>>;
      readonly paramsWithoutContext: unknown;
      readonly turn: (
        id: number,
        nativeTurnId: string,
        params: unknown,
      ) => Array<CodexReplay.CodexAppServerReplayEntry>;
      readonly inject: (id: number, ok: boolean) => Array<CodexReplay.CodexAppServerReplayEntry>;
    }) => Array<CodexReplay.CodexAppServerReplayEntry>;
    readonly onRequest?: (method: string) => Effect.Effect<void>;
  }) {
    const nativeThreadId = `${input.scenario}-thread`;
    const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
      nativeThreadId,
      codexInput: [{ type: "text", text: "work" }],
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      hasT3Mcp: true,
      toolDiscoveryCatalog: input.catalog,
      // The thread opened before the tools did, so Codex tells it about permissions itself.
      withoutPermissionsText: false,
    });
    const { additionalContext: _context, ...paramsWithoutContext } = params;
    const turn = (
      id: number,
      nativeTurnId: string,
      turnParams: unknown,
      compacts = false,
    ): Array<CodexReplay.CodexAppServerReplayEntry> => [
      {
        type: "expect_outbound",
        label: nativeTurnId,
        frame: { id, method: "turn/start", params: turnParams },
      },
      {
        type: "emit_inbound",
        label: nativeTurnId,
        frame: {
          id,
          result: { turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }) },
        },
      },
      {
        type: "emit_inbound",
        label: `${nativeTurnId} started`,
        frame: {
          method: "turn/started",
          params: {
            threadId: nativeThreadId,
            turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
          },
        },
      },
      ...(compacts
        ? [
            {
              type: "emit_inbound" as const,
              label: "compacted",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: { type: "contextCompaction", id: "compact-context" },
                },
              },
            },
          ]
        : []),
      {
        type: "emit_inbound",
        label: `${nativeTurnId} done`,
        frame: {
          method: "turn/completed",
          params: {
            threadId: nativeThreadId,
            turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
          },
        },
      },
    ];
    const inject = (id: number, ok: boolean): Array<CodexReplay.CodexAppServerReplayEntry> => [
      {
        type: "expect_outbound",
        label: "restore context",
        frame: {
          id,
          method: "thread/inject_items",
          params: {
            threadId: nativeThreadId,
            items: Object.entries(params.additionalContext ?? {}).map(([key, entry]) => ({
              type: "message",
              role: "developer",
              content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
            })),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "restore context",
        frame: ok ? { id, result: {} } : { id, error: { code: -32603, message: "inject failed" } },
      },
    ];
    const preamble = codexReplayPreamble({
      ...(input.codexVersion === undefined ? {} : { codexVersion: input.codexVersion }),
      nativeThreadId,
      nativeTurnId: "unused",
      prompt: "work",
    });
    const harness = yield* makeCodexReplayHarness(
      withReplayNativeConfig(
        makeCodexReplayTranscript({
          scenario: input.scenario,
          entries: [
            ...preamble.slice(0, 5),
            ...turn(3, "turn-1", params),
            ...turn(4, "turn-2", paramsWithoutContext, true),
            ...input.afterCompaction({ params, paramsWithoutContext, turn, inject }),
          ],
        }),
      ),
      undefined,
      input.onRequest,
    );
    yield* (yield* McpProviderSessions.McpProviderSessions).set({
      environmentId: EnvironmentId.make("test"),
      threadId: harness.threadId,
      providerSessionId: `${input.scenario}-session`,
      providerInstanceId: ProviderInstanceId.make("codex"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer test",
      browserToolsAvailable: true,
      ...(input.catalog === undefined
        ? {}
        : { toolDiscoveryCatalog: Effect.succeed(input.catalog) }),
    });
    let runs = 0;
    const runTurn = Effect.fn(function* () {
      runs += 1;
      const run = runs;
      yield* harness.runtime.startTurn({
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`${input.scenario}-attempt-${run}`),
          text: "work",
        }),
        runOrdinal: run,
        providerTurnOrdinal: run,
      });
      yield* awaitUntil(() => harness.terminalEvents().length === run, `turn ${run} terminal`);
    });
    const latestDigest = () =>
      harness.events.findLast((event) => event.type === "provider_thread.updated")?.providerThread
        .nativeMetadata?.codexAdditionalContextDigest;
    yield* runTurn();
    yield* runTurn();
    return { harness, runTurn, latestDigest };
  });

  it.effect("restores the context after a compaction and leaves it out of the next turn", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const { runTurn, latestDigest } = yield* makeCompactionRestoreScenario({
        scenario: "restore-pinned",
        afterCompaction: ({ paramsWithoutContext, turn, inject }) => [
          ...inject(5, true),
          ...turn(6, "turn-3", paramsWithoutContext),
        ],
        onRequest: (method) => Effect.sync(() => requests.push(method)),
      });
      // turn/completed started the restore without waiting; it records the digest.
      yield* awaitUntil(() => latestDigest() !== undefined, "restored digest");
      yield* runTurn();
      assert.deepEqual(requests.slice(-2), ["thread/inject_items", "turn/start"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("offers history search once after Codex condenses a chat", () =>
    Effect.gen(function* () {
      const { runTurn, harness, latestDigest } = yield* makeCompactionRestoreScenario({
        scenario: "search-history",
        codexVersion: "0.180.0",
        catalog: "t3_thread_list — List chats\nt3_thread_read — Read chat history",
        afterCompaction: ({ params, paramsWithoutContext, turn }) => [
          ...turn(5, "turn-3", {
            ...params,
            additionalContext: {
              ...params.additionalContext,
              t3_code_history: {
                kind: "application",
                value: `Your earlier messages in this chat were condensed, so facts you knew may be missing. Before you call something new or say you don't know it, search the whole chat: t3_thread_read({threadId:"thread-search-history",query:"<words>"}).`,
              },
            },
          }),
          // Clear the one-turn entry in Codex, then omit the unchanged context again.
          ...turn(6, "turn-4", params),
          ...turn(7, "turn-5", paramsWithoutContext),
        ],
      });
      const pending = () =>
        harness.events.findLast((event) => event.type === "provider_thread.updated")?.providerThread
          .nativeMetadata?.codexHistoryCondensed;
      assert.isTrue(pending(), "the reminder must survive a restart");
      yield* runTurn();
      assert.isUndefined(pending());
      const reminded = latestDigest();
      yield* runTurn();
      assert.notEqual(latestDigest(), reminded);
      yield* runTurn();
      assert.lengthOf(harness.terminalEvents(), 5);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("leaves the context to a Codex that keeps it over a compaction", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const { runTurn, latestDigest } = yield* makeCompactionRestoreScenario({
        scenario: "codex-keeps",
        codexVersion: "0.180.0",
        // The next turn/start names it again: Codex skips what it still holds.
        afterCompaction: ({ params, paramsWithoutContext, turn }) => [
          ...turn(5, "turn-3", params),
          ...turn(6, "turn-4", paramsWithoutContext),
        ],
        onRequest: (method) => Effect.sync(() => requests.push(method)),
      });
      yield* runTurn();
      assert.isDefined(latestDigest(), "turn 3 delivered the context");
      yield* runTurn();
      assert.notInclude(requests, "thread/inject_items");
      assert.isTrue(CodexAdapterV2.codexKeepsAdditionalContext("a b/0.175.0 (Ubuntu)"));
      assert.isFalse(CodexAdapterV2.codexKeepsAdditionalContext("codex/0.174.2"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("after a failed post-compaction restore the next turn/start sends the context", () =>
    Effect.gen(function* () {
      const { runTurn, latestDigest } = yield* makeCompactionRestoreScenario({
        scenario: "restore-failed",
        afterCompaction: ({ params, paramsWithoutContext, turn, inject }) => [
          ...inject(5, false),
          // No second injection: turn 3 carries its own current context.
          ...turn(6, "turn-3", params),
          ...turn(7, "turn-4", paramsWithoutContext),
        ],
      });
      yield* runTurn();
      assert.isDefined(latestDigest(), "turn 3 delivered the context");
      yield* runTurn();
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("resends T3 context after a turn that went out without it", () =>
    Effect.gen(function* () {
      const nativeThreadId = "context-off-thread";
      const paramsFor = (hasT3Mcp: boolean) =>
        CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId,
          codexInput: [{ type: "text", text: "work" }],
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          hasT3Mcp,
          withoutPermissionsText: false,
        });
      const withContext = yield* paramsFor(true);
      const withoutTools = yield* paramsFor(false);
      assert.isUndefined(withoutTools.additionalContext);
      const turn = (id: number, nativeTurnId: string, params: unknown) => [
        {
          type: "expect_outbound" as const,
          label: nativeTurnId,
          frame: { id, method: "turn/start", params },
        },
        {
          type: "emit_inbound" as const,
          label: nativeTurnId,
          frame: {
            id,
            result: { turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }) },
          },
        },
        {
          type: "emit_inbound" as const,
          label: `${nativeTurnId} done`,
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        },
      ];
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "unused",
        prompt: "work",
      });
      const harness = yield* makeCodexReplayHarness(
        withReplayNativeConfig(
          makeCodexReplayTranscript({
            scenario: "context-off",
            entries: [
              ...preamble.slice(0, 5),
              ...turn(3, "turn-1", withContext),
              ...turn(4, "turn-2", withoutTools),
              // The digest from turn 1 must not hide the context again.
              ...turn(5, "turn-3", withContext),
            ],
          }),
        ),
      );
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const setMcp = mcpSessions.set({
        environmentId: EnvironmentId.make("test"),
        threadId: harness.threadId,
        providerSessionId: "context-off-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: true,
      });
      for (const [run, before] of [
        [1, setMcp],
        [2, mcpSessions.clear(harness.threadId)],
        [3, setMcp],
      ] as const) {
        yield* before;
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`context-off-attempt-${run}`),
            text: "work",
          }),
          runOrdinal: run,
          providerTurnOrdinal: run,
        });
        yield* awaitUntil(() => harness.terminalEvents().length === run, `turn ${run} terminal`);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect(
    "the turn after a failed post-compaction restore records its digest on its own row",
    () =>
      Effect.gen(function* () {
        const { harness } = yield* makeCompactionRestoreScenario({
          scenario: "restore-failed-row",
          afterCompaction: ({ params, turn, inject }) => [
            ...inject(5, false),
            ...turn(6, "turn-3", params),
          ],
        });
        const eventsBeforeTurn3 = harness.events.length;
        // Turn 3 carries the orchestrator's updated active snapshot (lastRunOrdinal: 3).
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              status: "active",
              lastRunOrdinal: 3,
            },
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("restore-failed-row-attempt-3"),
            text: "work",
          }),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
        });
        yield* awaitUntil(() => harness.terminalEvents().length === 3, "turn 3 terminal");
        const turn3ThreadUpdate = harness.events
          .slice(eventsBeforeTurn3)
          .findLast((event) => event.type === "provider_thread.updated")?.providerThread;
        assert.isDefined(turn3ThreadUpdate?.nativeMetadata?.codexAdditionalContextDigest);
        assert.equal(turn3ThreadUpdate?.lastRunOrdinal, 3, "turn 3 must not write turn 2's row");
        assert.equal(
          turn3ThreadUpdate?.status,
          "active",
          "turn 3 must not write turn 2's idle status",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("a failed post-compaction restore injects nothing on a later turn without MCP", () =>
    Effect.gen(function* () {
      const nativeThreadId = "restore-failed-mcp-off-thread";
      const withoutTools = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId,
        codexInput: [{ type: "text", text: "work" }],
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        hasT3Mcp: false,
      });
      assert.isUndefined(withoutTools.additionalContext);
      const requestsAfterTurn2: Array<string> = [];
      let turn2Done = false;
      const { harness, runTurn } = yield* makeCompactionRestoreScenario({
        scenario: "restore-failed-mcp-off",
        afterCompaction: ({ turn, inject }) => [
          ...inject(5, false),
          // Turn 3 has hasT3Mcp=false; it must not inject turn 2's stale MCP context.
          ...turn(6, "turn-3", withoutTools),
        ],
        onRequest: (method) =>
          Effect.sync(() => {
            if (turn2Done) requestsAfterTurn2.push(method);
          }),
      });
      yield* awaitUntil(
        () =>
          harness.events.filter((event) => event.type === "provider_thread.updated").length >= 2,
        "compaction invalidation",
      );
      // Wait for the initial post-compaction restore failure to settle.
      for (let step = 0; step < 50; step++) yield* Effect.yieldNow;
      turn2Done = true;
      yield* (yield* McpProviderSessions.McpProviderSessions).clear(harness.threadId);
      yield* runTurn();
      assert.deepEqual(
        requestsAfterTurn2,
        ["turn/start"],
        "turn 3 without MCP must not inject the previous turn's instructions",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  // regression: #25191 a restarted app-server re-appends unchanged context after thread/resume
  it.effect("does not resend unchanged T3 context after an app-server restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "restart-context-thread";
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const withT3Mcp = (threadId: ThreadId) =>
          mcpSessions.set({
            environmentId: EnvironmentId.make("test"),
            threadId,
            providerSessionId: "restart-context-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
            endpoint: "http://127.0.0.1:43123/mcp",
            authorizationHeader: "Bearer test",
            browserToolsAvailable: true,
          });
        const contextParams = (
          text: string,
          appContext?: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
        ) =>
          CodexAdapterV2.buildCodexTurnStartParams({
            nativeThreadId,
            codexInput: [{ type: "text", text }],
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            hasT3Mcp: true,
            // The thread opened before the tools did, so Codex tells it about permissions itself.
            withoutPermissionsText: false,
            ...(appContext === undefined ? {} : { appContext }),
          });
        const completed = (id: number, nativeTurnId: string, method: string, params: unknown) =>
          [
            { type: "expect_outbound", label: method, frame: { id, method, params } },
            {
              type: "emit_inbound",
              label: method,
              frame: {
                id,
                result: { turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }) },
              },
            },
            {
              type: "emit_inbound",
              label: `${nativeTurnId} completed`,
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused-turn",
          prompt: "unused-prompt",
        }).slice(0, 5);
        const firstParams = yield* contextParams("before restart");

        const beforeRestart = yield* makeCodexReplayHarness(
          withReplayNativeConfig(
            makeCodexReplayTranscript({
              scenario: "restart-context-before",
              entries: [...preamble, ...completed(3, "turn-before", "turn/start", firstParams)],
            }),
          ),
        );
        yield* withT3Mcp(beforeRestart.threadId);
        yield* beforeRestart.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: beforeRestart.threadId,
            providerThread: beforeRestart.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("restart-context-before"),
            text: "before restart",
          }),
        );
        yield* beforeRestart.firstTerminal;
        const persistedProviderThread =
          beforeRestart.events.findLast((event) => event.type === "provider_thread.updated")
            ?.providerThread ?? beforeRestart.providerThread;
        const resumeParams = CodexAdapterV2.codexThreadRuntimeParams({
          chatId: beforeRestart.threadId,
          mcpSession: yield* mcpSessions.read(beforeRestart.threadId),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });

        const unchangedParams = yield* contextParams("after restart");
        const { additionalContext: _unchanged, ...unchangedWithoutContext } = unchangedParams;
        const appContext = [{ key: "mcp_app_todos_item-1", text: "Filtered to overdue" }];
        const changedParams = yield* contextParams("changed context", appContext);
        const afterRestart = yield* makeCodexReplayHarness(
          withReplayNativeConfig(
            makeCodexReplayTranscript({
              scenario: "restart-context-after",
              entries: [
                ...preamble,
                {
                  type: "expect_outbound",
                  label: "thread/resume",
                  frame: {
                    id: 3,
                    method: "thread/resume",
                    params: {
                      threadId: nativeThreadId,
                      excludeTurns: true,
                      ...resumeParams,
                    },
                  },
                },
                {
                  type: "emit_inbound",
                  label: "thread/resume",
                  frame: {
                    id: 3,
                    result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
                  },
                },
                {
                  type: "expect_outbound",
                  label: "unchanged context turn",
                  frame: { id: 4, method: "turn/start", params: unchangedWithoutContext },
                },
                {
                  type: "emit_inbound",
                  label: "unchanged context turn",
                  frame: {
                    id: 4,
                    result: {
                      turn: makeCodexReplayTurn({ id: "turn-after", status: "inProgress" }),
                    },
                  },
                },
                {
                  type: "emit_inbound",
                  label: "compacted",
                  frame: {
                    method: "item/completed",
                    params: {
                      threadId: nativeThreadId,
                      turnId: "turn-after",
                      item: { type: "contextCompaction", id: "compact-after-restart" },
                    },
                  },
                },
                {
                  type: "emit_inbound",
                  label: "turn-after completed",
                  frame: {
                    method: "turn/completed",
                    params: {
                      threadId: nativeThreadId,
                      turn: makeCodexReplayTurn({ id: "turn-after", status: "completed" }),
                    },
                  },
                },
                {
                  type: "expect_outbound",
                  label: "restore context",
                  frame: {
                    id: 5,
                    method: "thread/inject_items",
                    params: {
                      threadId: nativeThreadId,
                      items: Object.entries(unchangedParams.additionalContext ?? {}).map(
                        ([key, entry]) => ({
                          type: "message",
                          role: "developer",
                          content: [
                            { type: "input_text", text: `<${key}>${entry.value}</${key}>` },
                          ],
                        }),
                      ),
                    },
                  },
                },
                { type: "emit_inbound", label: "restored", frame: { id: 5, result: {} } },
                ...completed(6, "turn-changed", "turn/start", changedParams),
              ],
            }),
          ),
        );
        yield* withT3Mcp(afterRestart.threadId);
        const resumed = yield* afterRestart.runtime.resumeThread({
          providerThread: persistedProviderThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        yield* afterRestart.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: afterRestart.threadId,
            providerThread: resumed,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("restart-context-unchanged"),
            text: "after restart",
          }),
        );
        yield* afterRestart.awaitTerminal(1);
        const advancedProviderThread = {
          ...resumed,
          lastRunOrdinal: 2,
          handoffIds: [ContextHandoffId.make("restart-context-handoff")],
        };
        yield* afterRestart.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: afterRestart.threadId,
            providerThread: advancedProviderThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("restart-context-changed"),
            text: "changed context",
          }),
          appContext,
        });
        yield* afterRestart.awaitTerminal(2);
        assert.deepEqual(
          afterRestart.terminalEvents().map((event) => event.status),
          ["completed", "completed"],
        );
        const changedProviderThread = afterRestart.events.findLast(
          (event) => event.type === "provider_thread.updated",
        )?.providerThread;
        assert.equal(changedProviderThread?.lastRunOrdinal, 2);
        assert.deepEqual(changedProviderThread?.handoffIds, advancedProviderThread.handoffIds);
        assert.notEqual(
          changedProviderThread?.nativeMetadata?.codexAdditionalContextDigest,
          persistedProviderThread.nativeMetadata?.codexAdditionalContextDigest,
        );

        // Compaction before the first post-restart turn has nothing to restore, so the next turn resends.
        const compactTurnId = "turn-compact";
        const compactionItem = { type: "contextCompaction", id: "compact-before-turn" };
        const compactRestart = yield* makeCodexReplayHarness(
          withReplayNativeConfig(
            makeCodexReplayTranscript({
              scenario: "restart-context-compact",
              entries: [
                ...preamble,
                {
                  type: "expect_outbound",
                  label: "thread/resume",
                  frame: {
                    id: 3,
                    method: "thread/resume",
                    params: {
                      threadId: nativeThreadId,
                      excludeTurns: true,
                      ...resumeParams,
                    },
                  },
                },
                {
                  type: "emit_inbound",
                  label: "thread/resume",
                  frame: {
                    id: 3,
                    result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } },
                  },
                },
                {
                  type: "expect_outbound",
                  label: "compact",
                  frame: {
                    id: 4,
                    method: "thread/compact/start",
                    params: { threadId: nativeThreadId },
                  },
                },
                { type: "emit_inbound", label: "compact", frame: { id: 4, result: {} } },
                {
                  type: "emit_inbound",
                  label: "compact started",
                  frame: {
                    method: "turn/started",
                    params: {
                      threadId: nativeThreadId,
                      turn: makeCodexReplayTurn({ id: compactTurnId, status: "inProgress" }),
                    },
                  },
                },
                ...(["item/started", "item/completed"] as const).map((method) => ({
                  type: "emit_inbound" as const,
                  label: method,
                  frame: {
                    method,
                    params: {
                      threadId: nativeThreadId,
                      turnId: compactTurnId,
                      item: compactionItem,
                    },
                  },
                })),
                {
                  type: "emit_inbound",
                  label: "compact completed",
                  frame: {
                    method: "turn/completed",
                    params: {
                      threadId: nativeThreadId,
                      turn: makeCodexReplayTurn({ id: compactTurnId, status: "completed" }),
                    },
                  },
                },
                ...completed(5, "turn-after-compact", "turn/start", unchangedParams),
              ],
            }),
          ),
        );
        yield* withT3Mcp(compactRestart.threadId);
        const compactResumed = yield* compactRestart.runtime.resumeThread({
          providerThread: persistedProviderThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        yield* compactRestart.runtime.compactThread!(
          makeCodexTestTurnInput({
            threadId: compactRestart.threadId,
            providerThread: compactResumed,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("restart-context-compact"),
            text: "/compact",
          }),
        );
        yield* compactRestart.awaitTerminal(1);
        const invalidatedThread = compactRestart.events.findLast(
          (event) => event.type === "provider_thread.updated",
        )?.providerThread;
        assert.isDefined(invalidatedThread);
        assert.isUndefined(invalidatedThread?.nativeMetadata?.codexAdditionalContextDigest);
        assert.isTrue(invalidatedThread?.nativeMetadata?.codexHistoryCondensed);
        yield* compactRestart.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: compactRestart.threadId,
            providerThread: compactResumed,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("restart-context-after-compact"),
            text: "after restart",
          }),
        );
        yield* compactRestart.awaitTerminal(2);
        assert.deepEqual(
          compactRestart.terminalEvents().map((event) => event.status),
          ["completed", "completed"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect(
    "projects generated image lifecycle, bytes, paths, failures and unavailable results",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "codex-generated-image-" });
        const imagePath = `${directory}/generated.png`;
        const oversizedPath = `${directory}/oversized.png`;
        const png =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
        yield* fs.writeFile(imagePath, Buffer.from(png, "base64"));
        yield* fs.writeFile(oversizedPath, Buffer.from(png, "base64"));
        yield* fs.truncate(oversizedPath, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1);
        const nativeThreadId = "image-thread";
        const nativeTurnId = "image-turn";
        const notification = (
          method: "item/started" | "item/completed",
          item: Record<string, unknown>,
        ) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: {
            method,
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              item,
              startedAtMs: 1782622440500,
              completedAtMs: 1782622441000,
            },
          },
        });
        const item = (id: string, result: string, extra: Record<string, unknown> = {}) => ({
          type: "imageGeneration",
          id,
          status: "completed",
          result,
          ...extra,
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "generated-images",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
              notification("item/started", item("bytes", "", { status: "in_progress" })),
              notification(
                "item/completed",
                item("bytes", png, {
                  savedPath: null,
                  revisedPrompt: `A blue whale${"x".repeat(9_000)}`,
                  transparentBackground: true,
                }),
              ),
              notification("item/completed", {
                type: "imageGeneration",
                id: "path",
                status: "completed",
                fileId: "file-image",
                savedPath: imagePath,
              }),
              notification("item/completed", item("result-path", imagePath, { savedPath: null })),
              notification(
                "item/completed",
                item("failure", "", {
                  status: "failed",
                  failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: null },
                }),
              ),
              notification("item/completed", item("empty", "", { savedPath: null })),
              notification(
                "item/completed",
                item("oversized", `iVBORw0KGgo${"A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH)}`),
              ),
              notification(
                "item/completed",
                item("oversized-path", "", { savedPath: oversizedPath }),
              ),
              notification(
                "item/completed",
                item("malformed", "data:image/png;base64,not-an-image"),
              ),
              notification("item/started", item("interrupted", "", { status: "in_progress" })),
              {
                type: "emit_inbound",
                label: "interrupted",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                  },
                },
              },
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("images"),
            text: "work",
          }),
        );
        yield* harness.firstTerminal;
        const items = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.toolName === "image_gen"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          items.map((entry) => entry.status),
          [
            "running",
            "completed",
            "completed",
            "completed",
            "failed",
            "completed",
            "completed",
            "completed",
            "completed",
            "running",
            "interrupted",
          ],
        );
        assert.equal(items[0]!.id, items[1]!.id);
        assert.equal(items[0]!.ordinal, items[1]!.ordinal);
        assert.equal(items[1]!.title, "Generated image");
        assert.deepEqual(items[1]!.input, {
          revisedPrompt: `A blue whale${"x".repeat(8_192 - "A blue whale".length)}`,
          transparentBackground: true,
        });
        assert.deepEqual(items[1]!.output, [{ type: "image", mimeType: "image/png", data: png }]);
        assert.equal(items[2]!.viewedImagePath, imagePath);
        assert.equal(items[3]!.viewedImagePath, imagePath);
        assert.include(items[4]!.title!, "limit reached");
        assert.include(items[5]!.title!, "unavailable");
        assert.include(items[6]!.title!, "too large to show");
        assert.include(items[7]!.title!, "too large to show");
        assert.include(items[8]!.title!, "unavailable");
        const wire = projectTurnItemForWire(items[1]!);
        const detail = projectTurnItemForDetail(items[1]!);
        assert.notInclude(JSON.stringify(wire), png);
        assert.notInclude(JSON.stringify(detail), png);
        assert.deepEqual(wire.type === "dynamic_tool" ? wire.output : null, [
          { type: "image", mimeType: "image/png" },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("replays a generated image from persisted orchestration events", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "codex-image-replay-" });
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        for (const args of [
          ["init", "--quiet"],
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "--quiet",
            "-m",
            "Initial commit",
          ],
        ]) {
          assert.equal(Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }))), 0);
        }
        const nativeThreadId = "persisted-image-thread";
        const nativeTurnId = "persisted-image-turn";
        const png =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
        const transcript = makeCodexReplayTranscript({
          scenario: "persisted-generated-image",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
            {
              type: "emit_inbound",
              label: "image",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: {
                    type: "imageGeneration",
                    id: "image",
                    status: "completed",
                    result: png,
                    savedPath: null,
                  },
                  completedAtMs: 1782622441000,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const localTranscript = yield* decodeReplayTranscriptJson(
          (yield* encodeReplayTranscriptJson(transcript)).replaceAll(
            yield* encodeStringJson("/workspace"),
            yield* encodeStringJson(cwd),
          ),
        );
        const replayDriver = yield* CodexReplay.makeReplayDriver(
          withStdioServerReads(localTranscript),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:persisted-generated-image");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-persisted-image"),
            threadId,
            projectId: ProjectId.make("project:persisted-image"),
            title: "Image",
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const imagePersisted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "dynamic_tool" &&
                event.payload.toolName === "image_gen",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-persisted-image"),
            threadId,
            messageId: MessageId.make("message:persisted-image"),
            text: "work",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          yield* Fiber.join(imagePersisted);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const saved = projection.turnItems.find(
            (entry) => entry.type === "dynamic_tool" && entry.toolName === "image_gen",
          );
          assert.isDefined(saved);
          const fetched = yield* orchestrator.getTurnItem({ threadId, itemId: saved!.id });
          assert.deepEqual(fetched?.type === "dynamic_tool" ? fetched.output : null, [
            { type: "image", mimeType: "image/png", data: png },
          ]);
          const replayed = yield* orchestrator
            .streamStoredEventsFrom({ threadId, eventType: "turn-item.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "turn-item.updated" &&
                  stored.event.payload.id === saved!.id,
              ),
              Stream.take(1),
              Stream.runCollect,
            );
          assert.equal(replayed.length, 1);
          const replayedItem = replayed[0]!.event;
          assert.equal(replayedItem.type, "turn-item.updated");
          if (replayedItem.type === "turn-item.updated") {
            assert.notInclude(JSON.stringify(projectTurnItemForWire(replayedItem.payload)), png);
            assert.deepEqual(
              projectTurnItemForWire(replayedItem.payload).type === "dynamic_tool"
                ? (
                    projectTurnItemForWire(replayedItem.payload) as Extract<
                      OrchestrationV2TurnItem,
                      { type: "dynamic_tool" }
                    >
                  ).output
                : null,
              [{ type: "image", mimeType: "image/png" }],
            );
          }
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "codex-image-persistence", runtimePolicyOverride: { cwd } },
              CodexAdapterV2Testkit.layer({ transcript: localTranscript, driver: replayDriver }),
              { runEffectWorker: false },
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect("shows Codex sleep while running and settles it on completion or interruption", () =>
    Effect.gen(function* () {
      const nativeThreadId = "sleep-thread";
      const nativeTurnId = "sleep-turn";
      const sleeping = (
        id: string,
        durationMs: number,
        method: "item/started" | "item/completed",
      ) => ({
        type: "emit_inbound" as const,
        label: method,
        frame: {
          method,
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            item: { type: "sleep", id, durationMs },
            startedAtMs: 1782622440500,
            completedAtMs: 1782622441000,
          },
        },
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "sleep-activity",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
            sleeping("sleep-complete", 1500, "item/started"),
            sleeping("sleep-complete", 1500, "item/completed"),
            sleeping("sleep-interrupted", 5000, "item/started"),
            {
              type: "emit_inbound",
              label: "interrupted",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("sleep"),
          text: "work",
        }),
      );
      yield* harness.firstTerminal;
      const sleepItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [{ name: event.turnItem.toolName, status: event.turnItem.status }]
          : [],
      );
      assert.deepEqual(sleepItems, [
        { name: "Wait 1.5s", status: "running" },
        { name: "Waited 1.5s", status: "completed" },
        { name: "Wait 5s", status: "running" },
        { name: "Wait 5s", status: "interrupted" },
      ]);
      const firstSleep = harness.events.find(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
      );
      assert.deepEqual(
        firstSleep?.type === "turn_item.updated" && firstSleep.turnItem.type === "dynamic_tool"
          ? firstSleep.turnItem.wait
          : undefined,
        { until: "2026-06-28T04:54:02.000Z" },
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("shows a Codex wait for its agents while running and settles it at turn end", () =>
    Effect.gen(function* () {
      const nativeThreadId = "agent-wait-thread";
      const nativeTurnId = "agent-wait-turn";
      const waiting = (
        id: string,
        receiverThreadIds: ReadonlyArray<string>,
        method: "item/started" | "item/completed",
      ) => ({
        type: "emit_inbound" as const,
        label: `${method}/${id}`,
        frame: {
          method,
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            item: {
              type: "collabAgentToolCall",
              id,
              tool: "wait",
              status: method === "item/started" ? "inProgress" : "completed",
              senderThreadId: nativeThreadId,
              receiverThreadIds,
              agentsStates: {},
            },
            startedAtMs: 1782622440500,
            completedAtMs: 1782622441000,
          },
        },
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "agent-wait-activity",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
            waiting("wait-both", ["child-a", "child-b"], "item/started"),
            waiting("wait-both", ["child-a", "child-b"], "item/completed"),
            waiting("wait-one", ["child-a"], "item/started"),
            {
              type: "emit_inbound",
              label: "interrupted",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("agent-wait"),
          text: "work",
        }),
      );
      yield* harness.firstTerminal;
      const waitItems = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [
              {
                name: event.turnItem.toolName,
                status: event.turnItem.status,
                wait: event.turnItem.wait,
              },
            ]
          : [],
      );
      assert.deepEqual(waitItems, [
        { name: "Wait for 2 agents", status: "running", wait: { agents: 2 } },
        { name: "Waited for 2 agents", status: "completed", wait: { agents: 2 } },
        { name: "Wait for 1 agent", status: "running", wait: { agents: 1 } },
        { name: "Wait for 1 agent", status: "interrupted", wait: { agents: 1 } },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  // Codex sends no `item/completed` for a compaction that failed or was stopped.
  it.effect.each(["completed", "failed", "interrupted"] as const)(
    "compacts Codex with the native RPC and closes a compaction whose turn is %s",
    (status) =>
      Effect.scoped(
        Effect.gen(function* () {
          const nativeThreadId = "compact-thread";
          const nativeTurnId = "compact-turn";
          const item = { type: "contextCompaction", id: "compact-item" };
          const transcript = makeCodexReplayTranscript({
            scenario: "native-compaction",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "unused" }).slice(
                0,
                5,
              ),
              {
                type: "expect_outbound",
                label: "compact",
                frame: {
                  id: 3,
                  method: "thread/compact/start",
                  params: { threadId: nativeThreadId },
                },
              },
              { type: "emit_inbound", label: "compact", frame: { id: 3, result: {} } },
              {
                type: "emit_inbound",
                label: "start",
                frame: {
                  method: "turn/started",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }),
                  },
                },
              },
              ...(status === "completed"
                ? (["item/started", "item/completed"] as const)
                : (["item/started"] as const)
              ).map((method) => ({
                type: "emit_inbound" as const,
                label: method,
                frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, item } },
              })),
              {
                type: "emit_inbound",
                label: "complete",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status }),
                  },
                },
              },
            ],
          });
          const harness = yield* makeCodexReplayHarness(transcript);
          assert.isDefined(harness.runtime.compactThread);
          yield* harness.runtime.compactThread!(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("compact-attempt"),
              text: "/compact",
            }),
          );
          yield* harness.firstTerminal;
          const items = harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "compaction"
              ? [event.turnItem]
              : [],
          );
          assert.deepEqual(
            items.map((entry) => entry.status),
            ["running", status],
          );
          assert.equal(items[0]?.id, items[1]?.id);
          assert.equal(harness.terminalEvents()[0]?.status, status);
          assert.isBelow(
            harness.events.findLastIndex(
              (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
            ),
            harness.events.findIndex((event) => event.type === "turn.terminal"),
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect("resumes a provider thread without requesting or decoding its history", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-resume-metadata";
        const nativeThreadId = `native-${scenario}-thread`;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused-turn",
          prompt: "unused-prompt",
        }).slice(0, 5);
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...preamble,
            {
              type: "expect_outbound",
              label: "thread/resume",
              frame: {
                id: 3,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/resume",
              frame: { id: 3, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const resumed = yield* harness.runtime.resumeThread({
          providerThread: harness.providerThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });

        assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
        assert.equal(resumed.status, "idle");
        assert.equal(DateTime.toEpochMillis(resumed.updatedAt), 1782622450000);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each(
    (
      [
        ["recovers archived-session errors", "session saved-thread is archived", 0, ""],
        [
          "recovers unarchive hints",
          "Run `codex unarchive saved-thread` to unarchive it first.",
          0,
          "",
        ],
        ["preserves missing-thread errors", "thread not found", 3, "thread not found"],
        ["preserves missing-rollout errors", "no rollout found", 3, "no rollout found"],
        ["preserves authentication errors", "authentication failed", 3, "authentication failed"],
        [
          "preserves archived-workspace errors",
          "workspace is archived",
          3,
          "workspace is archived",
        ],
        [
          "preserves unrelated archive-path errors",
          "permission denied reading archived_sessions/saved-thread",
          3,
          "permission denied reading archived_sessions/saved-thread",
        ],
        [
          "propagates unarchive missing-thread errors",
          "session saved-thread is archived",
          4,
          "thread not found",
        ],
        [
          "propagates unarchive archived errors",
          "session saved-thread is archived",
          4,
          "session saved-thread is archived",
        ],
        [
          "propagates retry missing-thread errors",
          "session saved-thread is archived",
          5,
          "thread not found",
        ],
        [
          "does not retry archived errors twice",
          "session saved-thread is archived",
          5,
          "session saved-thread is archived",
        ],
      ] as const
    ).map(([name, resumeError, failAt, finalError]) => ({ name, resumeError, failAt, finalError })),
  )("$name", ({ name, resumeError, failAt, finalError }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "saved-thread";
        const params = {
          threadId: nativeThreadId,
          excludeTurns: true,
          cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
          model: CODEX_TEST_MODEL_SELECTION.model,
          config: CodexAdapterV2.CODEX_THREAD_CONFIG,
        };
        const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "unused-turn",
            prompt: "unused-prompt",
          }).slice(0, 5),
          {
            type: "expect_outbound",
            label: "resume archived thread",
            frame: { id: 3, method: "thread/resume", params },
          },
          {
            type: "emit_inbound",
            label: "resume error",
            frame: { id: 3, error: { code: -32600, message: resumeError } },
          },
        ];
        if (failAt !== 3) {
          entries.push(
            {
              type: "expect_outbound",
              label: "unarchive same thread",
              frame: { id: 4, method: "thread/unarchive", params: { threadId: nativeThreadId } },
            },
            {
              type: "emit_inbound",
              label: "unarchive result",
              frame:
                failAt === 4
                  ? { id: 4, error: { code: -32600, message: finalError } }
                  : { id: 4, result: { thread: { turns: [{ type: "unknown-history-item" }] } } },
            },
          );
        }
        if (failAt === 0 || failAt === 5) {
          entries.push(
            {
              type: "expect_outbound",
              label: "retry identical resume",
              frame: { id: 5, method: "thread/resume", params },
            },
            {
              type: "emit_inbound",
              label: "retry result",
              frame:
                failAt === 5
                  ? { id: 5, error: { code: -32600, message: finalError } }
                  : {
                      id: 5,
                      result: {
                        thread: {
                          id: nativeThreadId,
                          updatedAt: 1782622450,
                          turns: [{ type: "unknown-history-item" }],
                        },
                      },
                    },
            },
          );
        }
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: name, entries }),
        );
        const resume = harness.runtime.resumeThread({
          providerThread: harness.providerThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        if (failAt !== 0) {
          const error = yield* Effect.flip(resume);
          assert.equal(error._tag, "ProviderAdapterResumeThreadError");
          assert.nestedPropertyVal(error, "cause.errorMessage", finalError);
          assert.nestedPropertyVal(
            error,
            "cause.method",
            failAt === 4 ? "thread/unarchive" : "thread/resume",
          );
          // The thread start and the resume each read config first.
          assert.nestedPropertyVal(error, "cause.requestId", String(failAt + 2));
          return;
        }
        const resumed = yield* resume;
        assert.equal(resumed.id, harness.providerThread.id);
        assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
        assert.deepEqual(
          resumed.nativeConversationHeadRef,
          harness.providerThread.nativeConversationHeadRef,
        );
        assert.equal(resumed.status, "idle");
        assert.equal(DateTime.toEpochMillis(resumed.updatedAt), 1782622450000);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each([true, false])(
    "goes on in a full copy while another account still holds the session, allowed=%s",
    (copyWhenHeld) =>
      Effect.scoped(
        Effect.gen(function* () {
          const nativeThreadId = "held-thread";
          const held = `thread ${nativeThreadId} already has an active writer`;
          const params = {
            threadId: nativeThreadId,
            excludeTurns: true,
            cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
            model: CODEX_TEST_MODEL_SELECTION.model,
            config: CodexAdapterV2.CODEX_THREAD_CONFIG,
          };
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({
              scenario: "held-session",
              entries: [
                ...codexReplayPreamble({
                  nativeThreadId,
                  nativeTurnId: "unused-turn",
                  prompt: "unused-prompt",
                }).slice(0, 5),
                {
                  type: "expect_outbound",
                  label: "resume",
                  frame: { id: 3, method: "thread/resume", params },
                },
                {
                  type: "emit_inbound",
                  label: "held",
                  frame: { id: 3, error: { code: -32600, message: held } },
                },
                ...(copyWhenHeld
                  ? [
                      {
                        type: "expect_outbound" as const,
                        label: "copy",
                        frame: { id: 4, method: "thread/fork", params },
                      },
                      {
                        type: "emit_inbound" as const,
                        label: "copied",
                        frame: {
                          id: 4,
                          result: { thread: { id: "own-copy", updatedAt: 1782622450 } },
                        },
                      },
                    ]
                  : []),
              ],
            }),
          );
          const resume = harness.runtime.resumeThread({
            providerThread: harness.providerThread,
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            copyWhenHeld,
          });
          if (!copyWhenHeld) {
            assert.nestedPropertyVal(yield* Effect.flip(resume), "cause.errorMessage", held);
            return;
          }
          const resumed = yield* resume;
          assert.equal(resumed.id, harness.providerThread.id);
          assert.equal(resumed.nativeThreadRef?.nativeId, "own-copy");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  // Codex saves a turn before the message that started it, so a kill can leave the turn alone.
  it.effect.each([
    { latest: "previous", saved: false },
    { latest: "current", saved: true },
    { latest: "current without its message", saved: false },
    { latest: "two restarts without a message", saved: false },
    { latest: "resumed after the message", saved: true },
    { latest: "other", saved: undefined },
    { latest: "empty", saved: false },
  ] as const)(
    "checks for the prompt after Codex accepted turn/start but went silent (latest $latest)",
    ({ latest, saved: expected }) =>
      Effect.gen(function* () {
        const savedTurn = (
          id: string,
          status: "completed" | "interrupted",
          messageSaved = true,
        ) => ({
          ...makeCodexReplayTurn({ id, status }),
          itemsView: "summary",
          items: messageSaved
            ? [{ type: "userMessage", id: `${id}:prompt`, content: [{ type: "text", text: id }] }]
            : [],
        });
        const previous = savedTurn("previous", "completed");
        const history = {
          previous: [previous],
          current: [savedTurn("current", "interrupted"), previous],
          "current without its message": [savedTurn("current", "interrupted", false), previous],
          "two restarts without a message": [
            savedTurn("replacement", "interrupted", false),
            savedTurn("current", "interrupted", false),
            previous,
          ],
          "resumed after the message": [
            savedTurn("replacement", "interrupted", false),
            savedTurn("current", "interrupted"),
            previous,
          ],
          other: [savedTurn("other", "completed")],
          empty: [],
        }[latest];
        const nativeThreadId = "native-silent";
        const scenario = "codex-silent-" + latest;
        const entries = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "current",
          prompt: "Next",
        });
        const turn = yield* Effect.scoped(
          Effect.gen(function* () {
            const started = yield* Deferred.make<OrchestrationV2ProviderTurn>();
            const before = yield* makeCodexReplayHarness(
              makeCodexReplayTranscript({ scenario, entries }),
              (event) =>
                event.type === "provider_turn.updated"
                  ? Deferred.succeed(started, event.providerTurn)
                  : Effect.void,
            );
            yield* before.runtime.startTurn({
              ...makeCodexTestTurnInput({
                threadId: before.threadId,
                providerThread: before.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make(scenario),
                text: "Next",
              }),
              providerTurnOrdinal: latest === "empty" ? 1 : 2,
            });
            return yield* Deferred.await(started);
          }),
        );
        const after = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...entries.slice(0, 5),
              {
                type: "expect_outbound",
                label: "latest",
                frame: {
                  id: 3,
                  method: "thread/turns/list",
                  params: {
                    threadId: nativeThreadId,
                    cursor: null,
                    limit: 5,
                    sortDirection: "desc",
                    itemsView: "summary",
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "latest",
                frame: {
                  id: 3,
                  result: {
                    data: history,
                    nextCursor: null,
                  },
                },
              },
            ],
          }),
        );
        const saved = yield* (
          after.runtime.hasRestartPrompt?.({
            providerThread: after.providerThread,
            turn,
            text: "Next",
            previousNativeTurnId: latest === "empty" ? undefined : "previous",
          }) ?? Effect.succeed(undefined)
        );
        assert.equal(saved, expected);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("continues an interrupted native thread with empty input and reasoning summaries", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-restart-promptless";
        const nativeThreadId = "native-restart-promptless";
        const nativeTurnId = "turn-restart-promptless";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId,
          prompt: "unused",
        }).slice(0, 5);
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...preamble,
            {
              type: "expect_outbound",
              label: "resume",
              frame: {
                id: 3,
                method: "thread/resume",
                params: {
                  threadId: nativeThreadId,
                  excludeTurns: true,
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "resume",
              frame: { id: 3, result: { thread: { id: nativeThreadId, updatedAt: 1782622450 } } },
            },
            {
              type: "expect_outbound",
              label: "continue",
              frame: {
                id: 4,
                method: "turn/start",
                params: {
                  threadId: nativeThreadId,
                  input: [],
                  cwd: "/workspace",
                  model: "gpt-5.4",
                  approvalPolicy: "never",
                  approvalsReviewer: "user",
                  sandboxPolicy: { type: "dangerFullAccess" },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "continue",
              frame: {
                id: 4,
                result: { turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }) },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const resumed = yield* harness.runtime.resumeThread({
          providerThread: harness.providerThread,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: resumed,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-restart-promptless"),
            text: "Continue where you left off.",
          }),
          restartContinuationOfRunId: RunId.make("run-before-restart"),
        });
        assert.equal(resumed.nativeThreadRef?.nativeId, nativeThreadId);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each([
    [400, "This model is not supported when using Codex with a ChatGPT account."],
    [401, "Connection failed."],
    [402, "Connection failed."],
    [403, "Connection failed."],
    [429, "Insufficient credits."],
    [429, "Connection failed."],
    [429, "The model is overloaded. Please try again later."],
  ] as const)(
    "does not carry a transient retry hint across terminal HTTP %s (%s)",
    ([httpStatusCode, message]) =>
      Effect.gen(function* () {
        const scenario = `permanent-after-native-retry-${httpStatusCode}`;
        const nativeThreadId = `${scenario}-thread`;
        const nativeTurnId = `${scenario}-turn`;
        const prompt = "Continue the work.";
        const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
        entries.push(
          {
            type: "emit_inbound",
            label: "transient retry",
            frame: {
              method: "error",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                willRetry: true,
                error: {
                  message: "Connection failed.",
                  additionalDetails: null,
                  codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "permanent terminal",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: {
                  ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                  error: {
                    message,
                    codexErrorInfo: { httpConnectionFailed: { httpStatusCode } },
                  },
                },
              },
            },
          },
        );
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario, entries }),
          () => Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(scenario),
            text: prompt,
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0]!;
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(
          terminal.failure.class,
          httpStatusCode === 400
            ? "subscription_error"
            : httpStatusCode === 401
              ? "authentication_error"
              : httpStatusCode === 402
                ? "billing_error"
                : httpStatusCode === 403
                  ? "permission_error"
                  : "usage_limit",
        );
        assert.equal(terminal.failure.retryable, false);
        if (httpStatusCode === 429) {
          assert.equal(terminal.failure.code, "api_error_429");
          assert.equal(terminal.failure.message, message);
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each([
    { recorded: true, status: 400, retry: true },
    { recorded: false, status: 400, retry: false },
    { recorded: true, status: 403, retry: false },
  ])(
    "only retries a late interrupt after Codex recorded the prompt (%j)",
    ({ recorded, status, retry }) =>
      Effect.gen(function* () {
        const nativeThreadId = "late-interrupt-thread";
        const nativeTurnId = "late-interrupt-turn";
        const prompt = "Continue the task.";
        const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
        if (recorded) {
          entries.push({
            type: "emit_inbound",
            label: "user message",
            frame: {
              method: "item/completed",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                item: {
                  type: "userMessage",
                  id: "prompt",
                  content: [{ type: "text", text: prompt, text_elements: [] }],
                },
              },
            },
          });
        }
        entries.push({
          type: "emit_inbound",
          label: "late interrupt",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: {
                ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                error: {
                  codexErrorInfo: "other",
                  message: JSON.stringify({
                    type: "error",
                    status,
                    error: {
                      type: "invalid_request_error",
                      message: "no active upstream websocket for response.interrupt",
                    },
                  }),
                },
              },
            },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: "late-interrupt", entries }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("late-interrupt"),
            text: prompt,
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0]!;
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.retryable === true, retry);
        assert.equal(terminal.failure?.code, retry ? "codex_late_interrupt" : "other");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each(
    (["serverOverloaded", "flexUnavailable", "policyCapacityUnavailable", null] as const).flatMap(
      (code) =>
        [false, true].flatMap((notification) =>
          (["none", "output", "tool", "file-change"] as const).map((activity) => ({
            code,
            notification,
            activity,
          })),
        ),
    ),
  )(
    "reports $code as retryable without replay or history changes (notification=$notification, activity=$activity)",
    ({ code, notification, activity }) =>
      Effect.gen(function* () {
        const scenario = `capacity-${code}-${notification}-${activity}`;
        const message =
          code === "policyCapacityUnavailable"
            ? "Policy-restricted capacity is unavailable. Please try again later."
            : "Selected model is at capacity. Please try a different model";
        const nativeThreadId = `${scenario}-thread`;
        const nativeTurnId = `${scenario}-turn`;
        const prompt = "Review the code.";
        const requests: Array<{ method: string; params: unknown }> = [];
        const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
        if (activity !== "none") {
          entries.push({
            type: "emit_inbound",
            label: "activity",
            frame:
              activity === "output"
                ? {
                    method: "item/agentMessage/delta",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      itemId: "message",
                      delta: "Reviewing the code.",
                    },
                  }
                : {
                    method: "item/started",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      startedAtMs: 1782622445000,
                      item:
                        activity === "tool"
                          ? {
                              type: "commandExecution",
                              id: "command",
                              command: "pwd",
                              cwd: "/workspace",
                              processId: "42",
                              source: "unifiedExecStartup",
                              status: "inProgress",
                              commandActions: [{ type: "unknown", command: "pwd" }],
                              aggregatedOutput: null,
                              exitCode: null,
                              durationMs: null,
                            }
                          : { type: "fileChange", id: "edit", status: "completed", changes: [] },
                    },
                  },
          });
        }
        if (notification)
          entries.push({
            type: "emit_inbound",
            label: "error",
            frame: {
              method: "error",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                willRetry: false,
                error: {
                  message,
                  codexErrorInfo: code,
                  additionalDetails: `Capacity is temporarily unavailable. ${activity === "none" ? "x".repeat(5_000) : ""}`,
                },
              },
            },
          });
        entries.push({
          type: "emit_inbound",
          label: "capacity",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: {
                ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                error: {
                  message,
                  codexErrorInfo: code,
                },
              },
            },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario, entries }),
          () => Effect.void,
          (method, params) =>
            Effect.sync(() => {
              requests.push({ method, params });
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(scenario),
            text: prompt,
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0]!;
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.code, code);
        assert.equal(terminal.failure?.retryable, true);
        assert.include(terminal.failure?.message ?? "", "retry it or choose another current model");
        assert.include(
          terminal.failure?.message ?? "",
          notification ? "Capacity is temporarily unavailable." : message,
        );
        yield* TestClock.adjust("10 minutes");
        assert.equal(harness.terminalEvents().length, 1);
        assert.equal(requests.filter(({ method }) => method === "turn/start").length, 1);
        assert.isFalse(
          requests.some(
            ({ method }) =>
              method === "thread/revert" ||
              method === "thread/turns/list" ||
              method === "thread/rollback",
          ),
        );
        const start = requests.find(({ method }) => method === "turn/start");
        assert.deepInclude(start?.params, {
          input: [{ type: "text", text: prompt }],
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("shows an image Codex viewed as a previewable read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-image-view";
        const nativeThreadId = `native-${scenario}-thread`;
        const nativeTurnId = `native-${scenario}-turn`;
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt: "Look at the render.",
            }),
            {
              type: "emit_inbound",
              label: "item/completed/image-view",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1782622445010,
                  // Code mode's `tools.view_image` reports a file URL.
                  item: {
                    type: "imageView",
                    id: "exec-image-1",
                    path: "file:///tmp/render%20one.png",
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-image-view"),
            text: "Look at the render.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "Codex image view");

        const viewed = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? [event.turnItem]
            : [],
        );
        assert.lengthOf(viewed, 1);
        assert.equal(viewed[0]?.toolName, "view_image");
        assert.equal(viewed[0]?.viewedImagePath, "/tmp/render one.png");
        assert.equal(viewed[0]?.status, "completed");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it("keeps only previewable viewed-image paths", () => {
    assert.equal(CodexAdapterV2.codexViewedImagePath("/tmp/a.png"), "/tmp/a.png");
    assert.equal(
      CodexAdapterV2.codexViewedImagePath("file:///Users/me/shot%201.jpg"),
      "/Users/me/shot 1.jpg",
    );
    assert.isUndefined(CodexAdapterV2.codexViewedImagePath("/tmp/notes.txt"));
    assert.isUndefined(CodexAdapterV2.codexViewedImagePath("  "));
  });

  it.effect.each(["recovers", "stalls", "hits the hard limit"] as const)(
    "keeps a Codex turn alive while capacity attempts advance, then %s",
    (outcome) =>
      Effect.gen(function* () {
        const scenario = `codex-capacity-backoff-${outcome}`;
        const recovered = outcome === "recovers";
        const capped = outcome === "hits the hard limit";
        const attempts = recovered ? [1, 2, 3, 4, 5] : capped ? [1, 2, 3, 4, 5, 6] : [1, 2, 2];
        const nativeThreadId = `native-${scenario}-thread`;
        const nativeTurnId = `native-${scenario}-turn`;
        const prompt = "Continue.";
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
            ...attempts.map((attempt, index) => ({
              type: "emit_inbound" as const,
              label: `capacity-${index}`,
              afterMs: attempt === 1 ? 0 : capped ? 590_000 : 340_000,
              frame: {
                method: "error",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  willRetry: true,
                  error: {
                    message: `Reconnecting... ${attempt}/${capped ? 9 : 5}`,
                    additionalDetails:
                      "Selected model is at capacity. Please try a different model.",
                    codexErrorInfo:
                      attempt === 1
                        ? "serverOverloaded"
                        : {
                            responseStreamDisconnected: { httpStatusCode: null },
                          },
                  },
                },
              },
            })),
            ...(recovered
              ? []
              : [
                  {
                    type: "expect_outbound" as const,
                    label: "turn/interrupt",
                    frame: {
                      id: 4,
                      method: "turn/interrupt",
                      params: { threadId: nativeThreadId, turnId: nativeTurnId },
                    },
                  },
                  {
                    type: "emit_inbound" as const,
                    label: "turn/interrupt",
                    frame: { id: 4, result: {} },
                  },
                ]),
            {
              type: "emit_inbound",
              label: "turn/completed",
              afterMs: recovered ? 352_000 : 0,
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({
                    id: nativeTurnId,
                    status: recovered ? "completed" : "interrupted",
                  }),
                },
              },
            },
          ],
        });
        const retryShown = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? Deferred.succeed(retryShown, undefined)
            : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(scenario),
            text: prompt,
          }),
        );
        yield* Deferred.await(retryShown);
        yield* TestClock.adjust("10 minutes");
        assert.isEmpty(harness.terminalEvents());
        // A duplicate 2/5 at 680s must not renew the deadline from the real 2/5 at 340s.
        if (capped) {
          yield* TestClock.adjust("2399 seconds");
          assert.isEmpty(harness.terminalEvents());
          yield* TestClock.adjust("1 second");
        } else yield* TestClock.adjust(recovered ? "19 minutes" : "340 seconds");
        yield* harness.firstTerminal;
        assert.lengthOf(harness.terminalEvents(), 1);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          [recovered ? "completed" : "failed"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  const codexRetryNotice = (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly message: string;
    readonly afterMs?: number;
  }) => ({
    type: "emit_inbound" as const,
    label: input.message,
    afterMs: input.afterMs ?? 0,
    frame: {
      method: "error",
      params: {
        threadId: input.threadId,
        turnId: input.turnId,
        willRetry: true,
        error: {
          message: input.message,
          additionalDetails: "Connection failed: error sending request",
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
        },
      },
    },
  });
  const codexInterrupt = (id: number, threadId: string, turnId: string) => [
    {
      type: "expect_outbound" as const,
      label: "turn/interrupt",
      frame: { id, method: "turn/interrupt", params: { threadId, turnId } },
    },
    { type: "emit_inbound" as const, label: "turn/interrupt", frame: { id, result: {} } },
  ];

  it.effect.each(["item/started", "item/completed"] as const)("steer via %s ends retry", (method) =>
    Effect.gen(function* () {
      const threadId = "native-retry-steer-thread";
      const turnId = "native-retry-steer-turn";
      const steerMessageId = MessageId.make("message-retry-steer");
      const retryShown = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-retry-steer",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: threadId,
              nativeTurnId: turnId,
              prompt: "Continue.",
            }),
            codexRetryNotice({ threadId, turnId, message: "Reconnecting... 1/5" }),
            {
              type: "expect_outbound",
              label: "turn/steer",
              frame: {
                id: 4,
                method: "turn/steer",
                params: {
                  threadId,
                  clientUserMessageId: steerMessageId,
                  expectedTurnId: turnId,
                  input: [{ type: "text", text: "Try again." }],
                },
              },
            },
            {
              type: "emit_inbound",
              label: method,
              frame: {
                method,
                params: {
                  threadId,
                  turnId,
                  ...(method === "item/started" ? { startedAtMs: 0 } : { completedAtMs: 0 }),
                  item: {
                    type: "userMessage",
                    id: "retry-steer-item",
                    clientId: steerMessageId,
                    content: [{ type: "text", text: "Try again.", text_elements: [] }],
                  },
                },
              },
            },
            { type: "emit_inbound", label: "turn/steer", frame: { id: 4, result: { turnId } } },
            // Were the old limit still running, SSHCode would send an interrupt before this.
            {
              type: "emit_inbound",
              label: "turn/completed",
              afterMs: 180_000,
              frame: {
                method: "turn/completed",
                params: {
                  threadId,
                  turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? Deferred.succeed(retryShown, undefined)
            : Effect.void,
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("codex-retry-steer"),
        text: "Continue.",
      });
      yield* harness.runtime.startTurn(turnInput);
      yield* Deferred.await(retryShown);
      yield* TestClock.adjust("9 minutes");
      yield* harness.runtime.steerTurn({
        ...turnInput,
        providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeTurnId: turnId,
        }),
        message: { ...turnInput.message, messageId: steerMessageId, text: "Try again." },
      });
      yield* TestClock.adjust("2 minutes");
      assert.isEmpty(harness.terminalEvents());
      const retry = harness.events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.equal(retry?.type === "turn_item.updated" && retry.turnItem.status, "interrupted");
      yield* TestClock.adjust("1 minute");
      yield* harness.firstTerminal;
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("the time a computer slept does not count against Codex's attempts", () =>
    Effect.gen(function* () {
      const testClock = yield* TestClock.testClockWith(Effect.succeed);
      const awake = yield* Latch.make(true);
      // As on a Mac with its lid closed: time goes on, and what was due waits for the wake.
      const hostClock: TestClock.TestClock = {
        ...testClock,
        sleep: (duration) => testClock.sleep(duration).pipe(Effect.andThen(awake.await)),
      };
      yield* Effect.gen(function* () {
        const threadId = "native-retry-sleep-thread";
        const turnId = "native-retry-sleep-turn";
        const retryShown = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-retry-sleep",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: threadId,
                nativeTurnId: turnId,
                prompt: "Continue.",
              }),
              codexRetryNotice({
                threadId,
                turnId,
                message: "Reconnecting... waiting for network",
              }),
              ...codexInterrupt(4, threadId, turnId),
              {
                type: "emit_inbound",
                label: "turn/completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId,
                    turn: makeCodexReplayTurn({ id: turnId, status: "interrupted" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "error"
              ? Deferred.succeed(retryShown, undefined)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("codex-retry-sleep"),
            text: "Continue.",
          }),
        );
        yield* Deferred.await(retryShown);
        yield* TestClock.adjust("4 minutes");
        yield* awake.close;
        yield* TestClock.adjust("8 hours");
        yield* awake.open;
        yield* TestClock.adjust("5 minutes");
        assert.isEmpty(harness.terminalEvents());
        yield* TestClock.adjust("2 minutes");
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "failed");
      }).pipe(Effect.provideService(Clock.Clock, hostClock));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("a chat's Fast speed ends with the first message that no longer asks for it", () =>
    Effect.gen(function* () {
      const threadId = "native-speed-thread";
      const completed = (id: string) => ({
        type: "emit_inbound" as const,
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: { threadId, turn: makeCodexReplayTurn({ id, status: "completed" }) },
        },
      });
      const turn = (
        id: number,
        nativeTurnId: string,
        params: Record<string, unknown>,
      ): Array<CodexReplay.CodexAppServerReplayEntry> => [
        {
          type: "expect_outbound",
          label: "turn/start",
          frame: {
            id,
            method: "turn/start",
            params: {
              threadId,
              input: [{ type: "text", text: "Continue." }],
              cwd: "/workspace",
              model: "gpt-5.4",
              approvalPolicy: "never",
              approvalsReviewer: "user",
              sandboxPolicy: { type: "dangerFullAccess" },
              ...params,
            },
          },
        },
        {
          type: "emit_inbound",
          label: "turn/start",
          frame: {
            id,
            result: { turn: makeCodexReplayTurn({ id: nativeTurnId, status: "inProgress" }) },
          },
        },
        completed(nativeTurnId),
      ];
      const ended = yield* Queue.unbounded<string>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-speed-reset",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: threadId,
              nativeTurnId: "native-speed-turn-1",
              prompt: "Continue.",
              turnPolicy: { serviceTier: "priority" },
            }),
            completed("native-speed-turn-1"),
            {
              type: "expect_outbound",
              label: "config/read",
              frame: { id: 4, method: "config/read", params: { cwd: "/workspace" } },
            },
            {
              type: "emit_inbound",
              label: "config/read",
              frame: { id: 4, result: { config: { service_tier: null }, origins: {} } },
            },
            // Codex keeps the last speed for every later turn, so it has to be taken back.
            ...turn(5, "native-speed-turn-2", { serviceTier: null }),
            ...turn(6, "native-speed-turn-3", {}),
          ],
        }),
        (event) =>
          event.type === "turn.terminal" ? Queue.offer(ended, event.status) : Effect.void,
      );
      for (const attempt of [1, 2, 3]) {
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`codex-speed-${attempt}`),
            text: "Continue.",
          }),
          ...(attempt === 1
            ? {
                modelSelection: {
                  ...CODEX_TEST_MODEL_SELECTION,
                  options: [{ id: "serviceTier", value: "priority" }],
                },
              }
            : {}),
        });
        assert.equal(yield* Queue.take(ended), "completed");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  const exhaustedAllowance = {
    limitId: "codex",
    primary: { usedPercent: 100, resetsAt: 2000100000, windowDurationMins: 300 },
  };
  const allowanceResetAt = "2033-05-19T07:20:00.000Z";
  it.effect.each([
    {
      name: "disconnected",
      status: 529,
      details: "The response stream disconnected.",
      expectedClass: "transport_error",
    },
    {
      name: "available-account",
      account: {
        ...exhaustedAllowance,
        primary: { ...exhaustedAllowance.primary, usedPercent: 22 },
      },
      expectedClass: "provider_error",
    },
    {
      name: "live-snapshot",
      snapshot: exhaustedAllowance,
      expectedClass: "usage_limit",
      resetAt: allowanceResetAt,
    },
    {
      name: "quota-no-reset",
      account: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300 } },
      expectedClass: "usage_limit",
    },

    {
      name: "capacity-wording-on-429",
      account: null,
      details: "Selected model is at capacity. Please try a different model.",
      expectedClass: "provider_error",
    },
    { name: "account-unavailable", account: null, expectedClass: "provider_error" },
    { name: "account-timeout", blockedRead: true, expectedClass: "provider_error" },
    { name: "stop-during-read", blockedRead: true, expectedClass: "interrupted" },
    {
      name: "expired-snapshot",
      account: null,
      snapshot: {
        ...exhaustedAllowance,
        primary: { ...exhaustedAllowance.primary, resetsAt: 300 },
      },
      expectedClass: "provider_error",
    },
    {
      name: "exhausted-account",
      account: exhaustedAllowance,
      expectedClass: "usage_limit",
      resetAt: allowanceResetAt,
    },
    {
      name: "quota-message",
      details: "You’ve hit your usage limit. Try again at Nov 11th, 2033 3:37 PM.",
      expectedClass: "usage_limit",
      resetAt: DateTime.formatIso(
        DateTime.makeZonedUnsafe(
          { year: 2033, month: 11, day: 11, hour: 15, minute: 38 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        ),
      ),
    },
    {
      name: "retry-exhaustion-utc",
      account: null,
      code: "responseTooManyFailedAttempts",
      details:
        "exceeded retry limit, last status: 429 Too Many Requests. Try again at 2033-11-11 21:06:14 UTC.",
      expectedClass: "usage_limit",
      resetAt: "2033-11-11T21:06:14.000Z",
    },
    {
      name: "retry-exhaustion",
      account: null,
      code: "responseTooManyFailedAttempts",
      expectedClass: "usage_limit",
    },
  ] as const)("expires a stalled Codex retry from the first notice ($name)", (testCase) =>
    Effect.gen(function* () {
      const scenario = `codex-provider-retry-stall-${testCase.name}`;
      const code = "code" in testCase ? testCase.code : "responseStreamDisconnected";
      const details =
        "details" in testCase
          ? testCase.details
          : "exceeded retry limit, last status: 429 Too Many Requests";
      const readsAccount = "account" in testCase;
      const interruptId = readsAccount ? 5 : 4;
      const nativeThreadId = `native-${scenario}-thread`;
      const nativeTurnId = `native-${scenario}-turn`;
      const retryNotice = (attempt: number) => ({
        type: "emit_inbound" as const,
        label: `error/retry-${attempt}`,
        frame: {
          method: "error",
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            willRetry: true,
            error: {
              message: `Reconnecting... ${attempt}/5`,
              additionalDetails: details,
              codexErrorInfo: {
                [code]: { httpStatusCode: "status" in testCase ? testCase.status : 429 },
              },
            },
          },
        },
      });
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
          retryNotice(1),
          ...("snapshot" in testCase
            ? [
                {
                  type: "emit_inbound" as const,
                  label: "account/rateLimits/updated",
                  frame: {
                    method: "account/rateLimits/updated",
                    params: { rateLimits: testCase.snapshot },
                  },
                },
              ]
            : []),
          // A later notice in the same retry window must not push the deadline back.
          { ...retryNotice(2), afterMs: 5 * 60 * 1000 },
          ...(readsAccount
            ? [
                {
                  type: "expect_outbound" as const,
                  label: "account/rateLimits/read",
                  frame: { id: 4, method: "account/rateLimits/read", params: null },
                },
                {
                  type: "emit_inbound" as const,
                  label: "account/rateLimits/read",
                  frame: testCase.account
                    ? { id: 4, result: { rateLimits: testCase.account } }
                    : { id: 4, error: { code: -32600, message: "Not signed in." } },
                },
              ]
            : []),
          {
            type: "expect_outbound",
            label: "turn/interrupt",
            frame: {
              id: interruptId,
              method: "turn/interrupt",
              params: { threadId: nativeThreadId, turnId: nativeTurnId },
            },
          },
          { type: "emit_inbound", label: "turn/interrupt", frame: { id: interruptId, result: {} } },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
              },
            },
          },
        ],
      });
      const retryShown = yield* Deferred.make<void>();
      const interruptSent = yield* Deferred.make<void>();
      const accountRead = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? Deferred.succeed(retryShown, undefined)
            : Effect.void,
        (method) => {
          if (method === "turn/interrupt") return Deferred.succeed(interruptSent, undefined);
          if (method === "account/rateLimits/read")
            return Deferred.succeed(accountRead, undefined).pipe(
              Effect.andThen("blockedRead" in testCase ? Effect.never : Effect.void),
            );
          return Effect.void;
        },
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          text: "Continue.",
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
        }),
      );
      yield* Deferred.await(retryShown);
      yield* TestClock.adjust("9 minutes");
      assert.isEmpty(harness.terminalEvents());
      yield* TestClock.adjust("1 minute");
      if ("blockedRead" in testCase) {
        yield* Deferred.await(accountRead);
        assert.isEmpty(harness.terminalEvents());
        if (testCase.name === "stop-during-read") {
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
              driver: CodexAdapterV2.CODEX_DRIVER_KIND,
              nativeTurnId,
            }),
          });
        }
        yield* TestClock.adjust("3 seconds");
      }
      yield* harness.firstTerminal;
      yield* Deferred.await(interruptSent);
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.equal(yield* Deferred.isDone(accountRead), readsAccount || "blockedRead" in testCase);
      const terminal = harness.terminalEvents()[0];
      if (testCase.expectedClass === "interrupted") {
        assert.equal(terminal?.status, "interrupted");
        return;
      }
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.equal(
        terminal.failure.resetAt ?? null,
        "resetAt" in testCase ? testCase.resetAt : null,
      );
      assert.equal(terminal.failure.class, testCase.expectedClass);
      assert.equal(terminal.failure.retryable, false);
      assert.equal(
        terminal.failure.code,
        testCase.expectedClass === "usage_limit" ? "api_error_429" : code,
      );
      assert.equal(
        terminal.failure.message,
        testCase.expectedClass !== "provider_error"
          ? details
          : `The provider rate-limited the request and the retry timed out.\n${details}`,
      );
      assert.equal(terminal.retry?.attempt, 2);
      assert.equal(terminal.threadDisposition, "reusable");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("resolves retryable app-server errors on resumed provider activity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-provider-api-retry";
        const nativeThreadId = `native-${scenario}-thread`;
        const nativeTurnId = `native-${scenario}-turn`;
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt: "Open github.com.",
            }),
            {
              type: "emit_inbound",
              label: "error/retry",
              frame: {
                method: "error",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  willRetry: true,
                  error: {
                    message: "Reconnecting... 2/5",
                    additionalDetails: "The response stream disconnected.",
                    codexErrorInfo: {
                      responseStreamDisconnected: { httpStatusCode: 529 },
                    },
                  },
                },
              },
            },
            ...[1, 2, 3].map((pulse) => ({
              type: "emit_inbound" as const,
              label: `error/waiting-for-network-${pulse}`,
              frame: {
                method: "error",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  willRetry: true,
                  error: {
                    message: "Reconnecting... waiting for network",
                    additionalDetails: "Connection failed: error sending request",
                    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
                  },
                },
              },
            })),
            {
              type: "emit_inbound",
              label: "item/started/after-retry",
              frame: {
                method: "item/started",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  startedAtMs: 1782622445000,
                  item: {
                    type: "commandExecution",
                    id: "command-after-provider-retry",
                    command: "pwd",
                    cwd: "/workspace",
                    processId: "42",
                    source: "unifiedExecStartup",
                    status: "inProgress",
                    commandActions: [{ type: "unknown", command: "pwd" }],
                    aggregatedOutput: null,
                    exitCode: null,
                    durationMs: null,
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "item/completed/after-retry",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1782622445010,
                  item: {
                    type: "commandExecution",
                    id: "command-after-provider-retry",
                    command: "pwd",
                    cwd: "/workspace",
                    processId: "42",
                    source: "unifiedExecStartup",
                    status: "completed",
                    commandActions: [{ type: "unknown", command: "pwd" }],
                    aggregatedOutput: "/workspace\n",
                    exitCode: 0,
                    durationMs: 10,
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-provider-api-retry"),
            text: "Open github.com.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "Codex retry recovery");

        const retryItems = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.retry !== undefined
            ? [event.turnItem]
            : [],
        );
        assert.lengthOf(retryItems, 5);
        assert.equal(retryItems[0]?.status, "running");
        assert.equal(retryItems[0]?.failure.code, "responseStreamDisconnected");
        assert.deepEqual(retryItems[0]?.retry, {
          attempt: 2,
          maxAttempts: 5,
          retryDelayMs: null,
        });
        assert.equal(retryItems[1]?.failure.message, "Connection failed: error sending request");
        for (const item of retryItems.slice(1)) {
          assert.deepEqual(item.retry, retryItems[0]?.retry);
          assert.equal(item.id, retryItems[0]?.id);
        }
        assert.equal(retryItems.at(-1)?.status, "completed");
        assert.equal(retryItems.at(-1)?.title, "Provider recovered");

        const recoveredIndex = harness.events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "completed",
        );
        const resumedCommandIndex = harness.events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.input === "pwd",
        );
        const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
        assert.isAtLeast(recoveredIndex, 0);
        assert.isAbove(resumedCommandIndex, recoveredIndex);
        assert.isAbove(terminalIndex, resumedCommandIndex);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("stamps Codex items with their own start time, not the turn's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-item-start-times";
        const nativeThreadId = `native-${scenario}-thread`;
        const nativeTurnId = `native-${scenario}-turn`;
        const commandLifecycle = (id: string, startedAtMs: number) =>
          (["started", "completed"] as const).map((phase) => ({
            type: "emit_inbound" as const,
            label: `item/${phase}/${id}`,
            frame: {
              method: `item/${phase}`,
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                ...(phase === "started" ? { startedAtMs } : { completedAtMs: startedAtMs + 10 }),
                item: {
                  type: "commandExecution",
                  id,
                  command: "pwd",
                  cwd: "/workspace",
                  processId: "42",
                  source: "unifiedExecStartup",
                  status: phase === "started" ? "inProgress" : "completed",
                  commandActions: [{ type: "unknown", command: "pwd" }],
                  aggregatedOutput: phase === "started" ? null : "/workspace\n",
                  exitCode: phase === "started" ? null : 0,
                  durationMs: phase === "started" ? null : 10,
                },
              },
            },
          }));
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Run two commands." }),
            ...commandLifecycle("first-command", 1782622445000),
            ...commandLifecycle("second-command", 1782622505000),
            ...commandLifecycle("first-command", 1782622445000).slice(0, 1),
            ...(["started", "completed"] as const).map((phase) => ({
              type: "emit_inbound" as const,
              label: `item/${phase}/compaction`,
              frame: {
                method: `item/${phase}`,
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  ...(phase === "started"
                    ? { startedAtMs: 1782622565000 }
                    : { completedAtMs: 1782622575000 }),
                  item: { type: "contextCompaction", id: "compaction" },
                },
              },
            })),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-item-start-times"),
            text: "Run two commands.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "Codex item start times");

        const startedAtByItem = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          (event.turnItem.type === "command_execution" || event.turnItem.type === "compaction")
            ? [[event.turnItem.nativeItemRef?.nativeId, event.turnItem.startedAt] as const]
            : [],
        );
        assert.deepEqual(
          startedAtByItem.map(([id, startedAt]) => [id, startedAt?.epochMilliseconds]),
          [
            ["first-command", 1782622445000],
            ["first-command", 1782622445000],
            ["second-command", 1782622505000],
            ["second-command", 1782622505000],
            ["compaction", 1782622565000],
            ["compaction", 1782622565000],
          ],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each(["completed", "interrupted"] as const)(
    "retains Codex reasoning parts when the turn is %s",
    (terminalStatus) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scenario = `codex-reasoning-${terminalStatus}`;
          const nativeThreadId = `native-${scenario}-thread`;
          const nativeTurnId = `native-${scenario}-turn`;
          const prompt = "Explain the check.";
          const transcript = makeCodexReplayTranscript({
            scenario,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              ...[
                {
                  method: "item/reasoning/summaryTextDelta",
                  params: { itemId: "thought", summaryIndex: 0, delta: "Summary " },
                },
                {
                  method: "item/reasoning/summaryTextDelta",
                  params: { itemId: "thought", summaryIndex: 0, delta: "one" },
                },
                {
                  method: "item/reasoning/summaryTextDelta",
                  params: { itemId: "thought", summaryIndex: 1, delta: "Summary two" },
                },
                {
                  method: "item/reasoning/textDelta",
                  params: { itemId: "thought", contentIndex: 0, delta: "Raw trace" },
                },
                {
                  method: "item/completed",
                  params: {
                    item: {
                      type: "commandExecution",
                      id: "after-thought",
                      command: "pwd",
                      cwd: "/workspace",
                      processId: "42",
                      source: "unifiedExecStartup",
                      status: "completed",
                      commandActions: [{ type: "unknown", command: "pwd" }],
                      aggregatedOutput: "/workspace",
                      exitCode: 0,
                      durationMs: 1,
                    },
                  },
                },
                ...(terminalStatus === "completed"
                  ? [
                      {
                        method: "item/completed",
                        params: {
                          item: {
                            type: "reasoning",
                            id: "thought",
                            summary: ["Final summary one", "Summary two"],
                            content: ["Raw trace"],
                          },
                        },
                      },
                      {
                        method: "item/completed",
                        params: {
                          item: {
                            type: "reasoning",
                            id: "completion-only",
                            summary: ["Completion without deltas"],
                            content: [],
                          },
                        },
                      },
                      {
                        method: "item/reasoning/textDelta",
                        params: {
                          itemId: "delta-only",
                          contentIndex: 0,
                          delta: "Retained when completion omits content",
                        },
                      },
                      {
                        method: "item/completed",
                        params: {
                          item: { type: "reasoning", id: "delta-only", summary: [], content: [] },
                        },
                      },
                    ]
                  : []),
              ].map((event, index) => ({
                type: "emit_inbound" as const,
                label: `reasoning-${index}`,
                frame: {
                  method: event.method,
                  params: { threadId: nativeThreadId, turnId: nativeTurnId, ...event.params },
                },
              })),
              {
                type: "emit_inbound",
                label: "turn/completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: terminalStatus }),
                  },
                },
              },
            ],
          });
          const harness = yield* makeCodexReplayHarness(transcript);
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`attempt-${scenario}`),
              text: prompt,
            }),
          );
          yield* harness.firstTerminal;
          const latest = new Map(
            harness.events.flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "reasoning"
                ? [[event.turnItem.id, event.turnItem] as const]
                : [],
            ),
          );
          assert.deepEqual(
            [...latest.values()].map((item) => item.text),
            terminalStatus === "completed"
              ? [
                  "Final summary one",
                  "Summary two",
                  "Raw trace",
                  "Completion without deltas",
                  "Retained when completion omits content",
                ]
              : ["Summary one", "Summary two", "Raw trace"],
          );
          assert.isTrue([...latest.values()].every((item) => item.status === terminalStatus));
          assert.isTrue([...latest.values()].every((item) => item.streaming === false));
          assert.isTrue(
            [...latest.values()].every(
              (item) => item.runId !== null && item.providerTurnId !== null,
            ),
          );
          assert.equal(new Set([...latest.values()].map((item) => item.ordinal)).size, latest.size);
          const command = harness.events.find(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
          );
          assert.isDefined(command);
          if (command?.type === "turn_item.updated") {
            assert.isTrue(
              [...latest.values()]
                .slice(0, 3)
                .every((item) => item.ordinal < command.turnItem.ordinal),
            );
          }
          assert.deepEqual(assistantMessages(harness.events), []);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each(["initial", "replacement", "unreported"])(
    "replaces open reasoning parts when Codex restarts with the %s id",
    (mode) =>
      Effect.gen(function* () {
        const id = mode === "initial" ? "initial" : "replacement";
        const nativeThreadId = "reasoning-thread";
        const nativeTurnId = "reasoning-turn";
        const prompt = "Explain the check.";
        const frame = (method: string, params: object) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, ...params } },
        });
        const thought = (id: string) => ({ type: "reasoning", id, summary: [], content: [] });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "reasoning-retry",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              frame("item/started", { item: thought("initial") }),
              frame("item/reasoning/textDelta", {
                itemId: "initial",
                contentIndex: 0,
                delta: "Che",
              }),
              frame("item/reasoning/summaryTextDelta", {
                itemId: "initial",
                summaryIndex: 0,
                delta: "Old",
              }),
              ...(mode === "replacement"
                ? [
                    codexRetryNotice({
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      message: "Reconnecting... 1/5",
                    }),
                  ]
                : []),
              frame("item/started", { item: thought(id) }),
              frame("item/reasoning/textDelta", {
                itemId: id,
                contentIndex: 0,
                delta: "Checking.",
              }),
              frame("item/completed", { item: thought(id) }),
              frame("turn/completed", {
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              }),
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("reasoning-retry"),
            text: prompt,
          }),
        );
        yield* harness.firstTerminal;
        const rows = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "reasoning") continue;
          const item = event.turnItem;
          rows.set(item.id, item.text);
          if (item.status === "cancelled" && !item.text) rows.delete(item.id);
        }
        assert.deepEqual([...rows.values()], ["Checking."]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each(["initial", "replacement"])(
    "keeps only the rewritten plan when Codex restarts with the %s id",
    (id) =>
      Effect.gen(function* () {
        const nativeThreadId = "plan-thread";
        const nativeTurnId = "plan-turn";
        const prompt = "Plan the change.";
        const frame = (method: string, params: object, afterMs = 0) => ({
          type: "emit_inbound" as const,
          label: method,
          afterMs,
          frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, ...params } },
        });
        const plan = (id: string) => ({ type: "plan", id, text: "" });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "plan-retry",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
              frame("item/started", { item: plan("initial") }),
              frame("item/plan/delta", { itemId: "initial", delta: "1. F" }),
              frame("item/started", { item: plan(id) }, 500),
              frame("item/plan/delta", { itemId: id, delta: "1. Finish." }),
              frame("item/completed", { item: plan(id) }),
              frame("turn/completed", {
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              }),
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("plan-retry"),
            text: prompt,
          }),
        );
        yield* TestClock.adjust("1 second");
        yield* harness.firstTerminal;
        const plans = new Map<string, string>();
        const rows = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type === "plan.updated" && event.plan.kind === "proposed_plan") {
            if (event.plan.status === "active") plans.set(event.plan.id, event.plan.markdown);
            else plans.delete(event.plan.id);
          }
          if (event.type === "turn_item.updated" && event.turnItem.type === "proposed_plan")
            rows.set(event.turnItem.id, event.turnItem.markdown);
        }
        assert.deepEqual([...plans.values()], ["1. Finish."]);
        assert.deepEqual([...rows.values()].filter(Boolean), ["1. Finish."]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("keeps plans distinct when a later turn reuses the plan item id", () =>
    Effect.gen(function* () {
      const nativeThreadId = "plan-thread";
      const entries: CodexReplay.CodexAppServerReplayEntry[] = [];
      for (const ordinal of [1, 2] as const) {
        const nativeTurnId = `plan-turn-${ordinal}`;
        const prompt = `Plan ${ordinal}`;
        const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt });
        for (const entry of ordinal === 1 ? preamble : preamble.slice(-3)) {
          if (
            ordinal === 2 &&
            (entry.type === "expect_outbound" || entry.type === "emit_inbound") &&
            Predicate.isObject(entry.frame) &&
            "id" in entry.frame
          ) {
            entries.push({ ...entry, frame: { ...entry.frame, id: 4 } });
          } else entries.push(entry);
        }
        const params = { threadId: nativeThreadId, turnId: nativeTurnId };
        entries.push(
          {
            type: "emit_inbound",
            frame: {
              method: "item/completed",
              params: { ...params, item: { type: "plan", id: "proposal", text: prompt } },
            },
          },
          {
            type: "emit_inbound",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        );
      }
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({ scenario: "plan-turn-reuse", entries }),
      );
      for (const ordinal of [1, 2] as const) {
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`plan-${ordinal}`),
            text: `Plan ${ordinal}`,
          }),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
        });
        yield* harness.awaitTerminal(ordinal);
      }
      const plans = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "proposed_plan"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        plans.map((plan) => plan.markdown),
        ["Plan 1", "Plan 2"],
      );
      assert.notEqual(plans[0]?.planId, plans[1]?.planId);
      assert.notEqual(plans[0]?.nodeId, plans[1]?.nodeId);
      assert.notEqual(plans[0]?.id, plans[1]?.id);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("streams a proposed plan a few times a second instead of once per delta", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-plan-delta-coalescing";
        const nativeThreadId = `native-${scenario}-thread`;
        const nativeTurnId = `native-${scenario}-turn`;
        const prompt = "Plan the change.";
        // 100 deltas, 20 ms apart: a two second stream.
        const deltas = Array.from({ length: 100 }, (_, index) => `step ${index}\n`);
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
            ...deltas.map((delta, index): CodexReplay.CodexAppServerReplayEntry => ({
              type: "emit_inbound",
              label: `item/plan/delta/${index}`,
              afterMs: 20,
              frame: {
                method: "item/plan/delta",
                params: { threadId: nativeThreadId, turnId: nativeTurnId, itemId: "plan", delta },
              },
            })),
            {
              type: "emit_inbound",
              label: "item/completed/plan",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  item: { type: "plan", id: "plan", text: "" },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-${scenario}`),
            text: prompt,
          }),
        );
        for (let step = 0; step < 200 && harness.terminalEvents().length === 0; step += 1) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("20 millis");
        }
        yield* harness.firstTerminal;

        const plans = harness.events.flatMap((event) =>
          event.type === "plan.updated" && event.plan.kind === "proposed_plan" ? [event.plan] : [],
        );
        const planItems = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "proposed_plan"
            ? [event.turnItem]
            : [],
        );
        // One update per 400 ms of the stream, plus the completion.
        assert.isAtLeast(plans.length, 2);
        assert.isAtMost(plans.length, 7);
        assert.equal(planItems.length, plans.length);
        assert.equal(plans.at(-1)?.markdown, deltas.join(""));
        assert.deepEqual(
          planItems.map((item) => item.streaming),
          [...Array.from({ length: planItems.length - 1 }, () => true), false],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("marks a file change and a command denied by Codex as declined", () =>
    Effect.gen(function* () {
      const scenario = "codex-auto-review-denied-patch";
      const nativeThreadId = `native-${scenario}-thread`;
      const nativeTurnId = `native-${scenario}-turn`;
      const patchItem = (status: "inProgress" | "declined") => ({
        type: "fileChange",
        id: "patch-denied",
        status,
        changes: [
          {
            path: "/workspace/.env",
            kind: { type: "update", move_path: null },
            diff: "-A=1\n+A=2\n",
          },
        ],
      });
      const frame = (method: string, params: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label: method,
        frame: { method, params: { threadId: nativeThreadId, turnId: nativeTurnId, ...params } },
      });
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Edit it." }),
          frame("item/started", { startedAtMs: 1782622445000, item: patchItem("inProgress") }),
          frame("item/autoApprovalReview/completed", {
            reviewId: "review-1",
            targetItemId: "patch-denied",
            startedAtMs: 1782622445001,
            completedAtMs: 1782622445002,
            decisionSource: "agent",
            action: { type: "applyPatch", cwd: "/workspace", files: ["/workspace/.env"] },
            review: {
              status: "denied",
              riskLevel: "high",
              userAuthorization: "low",
              rationale: "Edits a secrets file.",
            },
          }),
          frame("item/completed", { completedAtMs: 1782622445003, item: patchItem("declined") }),
          frame("item/completed", {
            completedAtMs: 1782622445004,
            item: {
              type: "commandExecution",
              id: "command-denied",
              command: "npm run build",
              cwd: "/workspace",
              processId: null,
              source: "agent",
              status: "declined",
              commandActions: [],
              aggregatedOutput: null,
              exitCode: null,
              durationMs: null,
            },
          }),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-${scenario}`),
          text: "Edit it.",
        }),
      );
      yield* harness.awaitTerminal(1);

      const declined = harness.events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "file_change",
      );
      assert.isTrue(declined?.type === "turn_item.updated");
      if (declined?.type !== "turn_item.updated") return;
      assert.strictEqual(declined.turnItem.status, "cancelled");
      assert.strictEqual(declined.turnItem.toolNonExecutionKind, "declined");
      const command = harness.events.findLast(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
      );
      assert.ok(command?.type === "turn_item.updated");
      assert.strictEqual(command.turnItem.status, "cancelled");
      assert.strictEqual(command.turnItem.toolNonExecutionKind, "declined");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  const finalAnswerTranscript = (
    scenario: string,
    answers: ReadonlyArray<{
      readonly id: string;
      readonly text: string;
      readonly phase?: "commentary" | "partial_answer" | "final_answer" | null;
      readonly omitPhase?: boolean;
      readonly streamed?: boolean;
      readonly completionDelayMs?: number;
      /** "unreported" is Codex reconnecting without a word about it. */ readonly retry?:
        | boolean
        | "unreported";
    }>,
    snapshot?: {
      readonly view: "summary" | "full";
      readonly replies: ReadonlyArray<{ readonly id: string; readonly text: string }>;
    },
    terminalStatus: "completed" | "interrupted" | "failed" = "completed",
  ) => {
    const nativeThreadId = `native-${scenario}-thread`;
    const nativeTurnId = `native-${scenario}-turn`;
    const prompt = "Reply with the requested recovery marker.";
    return makeCodexReplayTranscript({
      scenario,
      entries: [
        ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }),
        ...answers.flatMap(
          (answer, index): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => {
            const phase = answer.omitPhase
              ? {}
              : { phase: answer.phase === undefined ? ("final_answer" as const) : answer.phase };
            const completed: CodexReplay.CodexAppServerReplayEntry = {
              type: "emit_inbound",
              label: `item/completed/${answer.id}`,
              ...(answer.completionDelayMs === undefined
                ? {}
                : { afterMs: answer.completionDelayMs }),
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "agentMessage",
                    id: answer.id,
                    text: answer.text,
                    ...phase,
                    memoryCitation: null,
                  },
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1782622441000 + index,
                },
              },
            };
            if (!answer.streamed) {
              return [completed];
            }
            return [
              {
                type: "emit_inbound",
                label: `item/started/${answer.id}`,
                frame: {
                  method: "item/started",
                  params: {
                    item: {
                      type: "agentMessage",
                      id: answer.id,
                      text: "",
                      ...phase,
                      memoryCitation: null,
                    },
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    startedAtMs: 1782622440500 + index,
                  },
                },
              },
              {
                type: "emit_inbound",
                label: `item/agentMessage/delta/${answer.id}`,
                frame: {
                  method: "item/agentMessage/delta",
                  params: {
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    itemId: answer.id,
                    delta: answer.text,
                  },
                },
              },
              ...(answer.retry === "unreported"
                ? []
                : [
                    answer.retry
                      ? {
                          type: "emit_inbound" as const,
                          label: `error/retry/${answer.id}`,
                          frame: {
                            method: "error",
                            params: {
                              threadId: nativeThreadId,
                              turnId: nativeTurnId,
                              willRetry: true,
                              error: {
                                message: "Reconnecting... waiting for network",
                                additionalDetails: "Upstream rate limit exceeded",
                                codexErrorInfo: {
                                  responseStreamDisconnected: { httpStatusCode: 429 },
                                },
                              },
                            },
                          },
                        }
                      : completed,
                  ]),
            ];
          },
        ),
        {
          type: "emit_inbound",
          label: "turn/completed",
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: {
                ...makeCodexReplayTurn({ id: nativeTurnId, status: terminalStatus }),
                ...(snapshot && {
                  itemsView: snapshot.view,
                  items: snapshot.replies.map((reply) => ({
                    ...reply,
                    type: "agentMessage",
                    phase: "final_answer",
                    memoryCitation: null,
                  })),
                }),
              },
            },
          },
        },
      ],
    });
  };

  const replayReplies = Effect.fnUntraced(function* (
    transcript: ReturnType<typeof finalAnswerTranscript>,
  ) {
    const harness = yield* makeCodexReplayHarness(transcript);
    yield* harness.runtime.startTurn(
      makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-retry"),
        text: "Reply with the requested recovery marker.",
      }),
    );
    yield* harness.awaitTerminal(1);
    return {
      messages: assistantMessages(harness.events).map((event) => event.message.text),
      items: assistantTurnItems(harness.events),
    };
  });
  const replyLayers = Layer.mergeAll(
    IdAllocator.layer,
    McpProviderSessions.layer,
    NodeServices.layer,
  );

  it.effect.each(["interrupted", "failed"] as const)(
    "discards a replaced reply when the turn is %s",
    (status) =>
      Effect.gen(function* () {
        const { messages, items } = yield* replayReplies(
          finalAnswerTranscript(
            "replaced",
            [
              { id: "draft", text: "Partial dra", streamed: true, retry: true },
              { id: "final", text: "The final reply" },
              {
                id: "pending",
                text: "Still pending",
                phase: "commentary",
                streamed: true,
                retry: true,
              },
            ],
            undefined,
            status,
          ),
        );
        assert.deepEqual(messages, ["The final reply", "Still pending"]);
        assert.equal(
          items.findLast((item) => item.nativeItemRef?.nativeId === "draft")?.status,
          "cancelled",
        );
        assert.equal(
          items.findLast((item) => item.nativeItemRef?.nativeId === "pending")?.status,
          "interrupted",
        );
      }).pipe(Effect.provide(replyLayers)),
  );

  it.effect.each(["commentary", "partial_answer"] as const)(
    "withdraws a retried %s message",
    (phase) =>
      Effect.gen(function* () {
        for (const retry of [true, "unreported"] as const) {
          const { messages, items } = yield* replayReplies(
            finalAnswerTranscript("commentary-retry", [
              { id: "draft", text: "Checking the fi", streamed: true, retry, phase },
              { id: "replacement", text: "Checking the files.", phase },
            ]),
          );
          assert.deepEqual(messages, ["Checking the files."]);
          assert.equal(
            items.findLast((item) => item.nativeItemRef?.nativeId === "draft")?.status,
            "cancelled",
          );
        }
      }).pipe(Effect.provide(replyLayers)),
  );

  it.effect.each([true, false])(
    "keeps the correct text when a reply id restarts (previous draft: %s)",
    (draft) =>
      Effect.gen(function* () {
        const { messages, items } = yield* replayReplies(
          finalAnswerTranscript(
            "restarted-id",
            [
              {
                id: "x",
                text: draft ? "Old partial" : "Full answer",
                streamed: true,
                retry: draft,
              },
              { id: "x", text: "New partial", streamed: true, retry: true },
            ],
            undefined,
            "interrupted",
          ),
        );
        const expected = draft ? "New partial" : "Full answer";
        assert.deepEqual(messages, [expected]);
        const latest = items.at(-1);
        assert.equal(latest?.text, expected);
        assert.equal(latest?.status, draft ? "interrupted" : "completed");
      }).pipe(Effect.provide(replyLayers)),
  );

  it.effect.each(["final", "draft-1", "draft-3"])(
    "persists only the completed reply after stream retries (completed item: %s)",
    (completedItemId) =>
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-retried-final-answer", [
          { id: "commentary", text: "Checking the sources", phase: "commentary" },
          { id: "draft-1", text: "First incomplete reply", streamed: true, retry: true },
          { id: "draft-2", text: "Second incomplete reply", streamed: true, retry: true },
          { id: "draft-3", text: "Third incomplete reply", streamed: true, retry: true },
          { id: completedItemId, text: "The completed reply" },
        ]);
        const ready = yield* Deferred.make<void>();
        const visible = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          transcript,
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.streaming &&
            event.turnItem.nativeItemRef?.nativeId === "draft-1"
              ? Deferred.succeed(visible, undefined)
              : Effect.void,
          undefined,
          undefined,
          (method) =>
            method === "error"
              ? Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-retried-final-answer"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* Deferred.await(ready);
        yield* TestClock.adjust("50 millis");
        yield* Deferred.await(visible);
        yield* Deferred.succeed(release, undefined);
        yield* harness.awaitTerminal(1);
        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["Checking the sources", "The completed reply"],
        );
        const latest = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
              ? [[event.turnItem.id, event.turnItem] as const]
              : [],
          ),
        );
        assert.deepEqual(
          [...latest.values()].filter((item) => item.text).map((item) => item.text),
          ["Checking the sources", "The completed reply"],
        );
        assert.isTrue([...latest.values()].every((item) => !item.streaming));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each(["no replacement", "duplicate completion", "terminal confirms both"] as const)(
    "keeps a valid reply across a reconnect (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const original = { id: "original", text: "Original answer" };
        const next = { id: "next", text: "Another valid answer" };
        const both = scenario === "terminal confirms both";
        const duplicate = scenario === "duplicate completion";
        const harness = yield* makeCodexReplayHarness(
          finalAnswerTranscript(
            "confirmed-after-retry",
            [
              ...(duplicate ? [next] : []),
              { ...original, streamed: true, retry: true },
              ...(both || duplicate ? [next] : []),
            ],
            both ? { view: "full", replies: [original, next] } : undefined,
          ),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("confirmed-after-retry"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* harness.awaitTerminal(1);
        assert.sameMembers(
          assistantMessages(harness.events).map((event) => event.message.text),
          both || duplicate ? [original.text, next.text] : [original.text],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each([
    { id: "original", phase: "final_answer" },
    { id: "replacement", phase: "final_answer" },
    { id: "original", phase: "commentary" },
  ] as const)("recovers the terminal summary for $id after a $phase draft", ({ id, phase }) =>
    Effect.gen(function* () {
      const { messages } = yield* replayReplies(
        finalAnswerTranscript(
          "snapshot-only-reply",
          [{ id: "original", phase, text: "Partial", streamed: true, retry: true }],
          { view: "summary", replies: [{ id, text: "Complete reply" }] },
        ),
      );
      assert.deepEqual(messages, ["Complete reply"]);
    }).pipe(Effect.provide(replyLayers)),
  );

  it.effect.each(["same", "replacement", "no draft"] as const)(
    "keeps a final answer reported only at turn completion without a retry notice (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const status = { id: "status", text: "Checking.", phase: "commentary" as const };
        const draft = {
          id: "original",
          text: "Part",
          streamed: true,
          retry: "unreported" as const,
        };
        const { messages } = yield* replayReplies(
          finalAnswerTranscript(
            "unannounced-snapshot-answer",
            scenario === "no draft" ? [status] : [status, draft],
            {
              view: scenario === "same" ? "full" : "summary",
              replies: [{ id: scenario === "same" ? draft.id : "final", text: "Complete reply." }],
            },
          ),
        );
        assert.deepEqual(messages, [status.text, "Complete reply."]);
      }).pipe(Effect.provide(replyLayers)),
  );

  it.effect("keeps a replayed assistant prefix once when Stop arrives before item completion", () =>
    Effect.gen(function* () {
      const scenario = "rejoined-answer";
      const ids = { threadId: `native-${scenario}-thread`, turnId: `native-${scenario}-turn` };
      const base = finalAnswerTranscript(scenario, [], undefined, "interrupted");
      const { messages } = yield* replayReplies(
        makeCodexReplayTranscript({
          scenario,
          entries: [
            ...base.entries.slice(0, -1),
            ...answerFrames(ids, "answer", [
              ["item/started", ""],
              ["item/agentMessage/delta", "Still"],
              ["item/started", "Still working"],
              ["item/started", "Still working"],
              ["item/agentMessage/delta", " on it"],
            ]),
            ...base.entries.slice(-1),
          ],
        }),
      );
      assert.deepEqual(messages, ["Still working on it"]);
    }).pipe(Effect.provide(replyLayers)),
  );

  it.effect("marks a reply cut off by Stop interrupted", () =>
    Effect.gen(function* () {
      const scenario = "codex-stopped-reply";
      const base = finalAnswerTranscript(scenario, [
        { id: "status", text: "Checking the files", phase: "commentary", streamed: true },
        { id: "probe-reply", text: "Partial reply", streamed: true },
      ]);
      const [threadId, turnId] = [`native-${scenario}-thread`, `native-${scenario}-turn`];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          entries: [
            ...base.entries.slice(0, -2),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId,
                  turn: makeCodexReplayTurn({ id: turnId, status: "interrupted" }),
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-stopped-reply"),
          text: "Reply with the requested recovery marker.",
        }),
      );
      yield* harness.awaitTerminal(1);
      const finalState = (id: string) => {
        const item = harness.events
          .flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
              ? [event.turnItem]
              : [],
          )
          .findLast((turnItem) => turnItem.nativeItemRef?.nativeId === id);
        const node = harness.events
          .flatMap((event) => (event.type === "node.updated" ? [event.node] : []))
          .findLast((candidate) => candidate.nativeItemRef?.nativeId === id);
        return [item?.text, item?.streaming, item?.status, node?.status];
      };
      assert.deepEqual(finalState("status"), [
        "Checking the files",
        false,
        "completed",
        "completed",
      ]);
      assert.deepEqual(finalState("probe-reply"), [
        "Partial reply",
        false,
        "interrupted",
        "interrupted",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("suppresses a trailing empty final answer after a non-empty final answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-redundant-empty-final", [
          { id: "answer-non-empty", text: "CODEX_RECOVERY_OK" },
          { id: "answer-empty", text: "" },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-redundant-empty-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["CODEX_RECOVERY_OK"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("streams text on the turn item and sends the message once, when it completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-streamed-message-once", [
          { id: "answer", text: "CODEX_RECOVERY_OK", streamed: true, completionDelayMs: 100 },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-streamed-message-once"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("50 millis");
        yield* awaitUntil(
          () => assistantTurnItems(harness.events).length === 1,
          "streamed turn item",
        );
        assert.deepEqual(
          assistantTurnItems(harness.events).map(({ text, streaming }) => ({ text, streaming })),
          [{ text: "CODEX_RECOVERY_OK", streaming: true }],
        );
        assert.deepEqual(assistantMessages(harness.events), []);

        yield* TestClock.adjust("50 millis");
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");
        assert.deepEqual(
          assistantMessages(harness.events).map(({ message }) => ({
            text: message.text,
            streaming: message.streaming,
          })),
          [{ text: "CODEX_RECOVERY_OK", streaming: false }],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("leaves out the card and source marks meant for ChatGPT's own apps", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const card = '\u{e200}genui\u{e202}{"display_automation":{"id":"A1"}}\u{e201}';
        const transcript = finalAnswerTranscript("codex-app-marks", [
          { id: "whole", text: `Reminder set.${card}`, phase: "commentary" },
          {
            id: "cited",
            text: "Sunny \u{e200}cite\u{e202}turn0search0\u{e202}turn1view0\u{e201}.",
          },
          { id: "uncited-replay", text: "Sunny." },
          { id: "only-card", text: card },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-app-marks"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["Reminder set.", "Sunny."],
        );
        assert.deepEqual(
          [...new Set(assistantTurnItems(harness.events).map((item) => item.text))],
          ["Reminder set.", "Sunny."],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("streams phase-less replies and keeps repeated messages from distinct items", () =>
    Effect.gen(function* () {
      const beforeCompletion = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let completions = 0;
      const harness = yield* makeCodexReplayHarness(
        finalAnswerTranscript("codex-phaseless-replies", [
          { id: "a", text: "Checking", omitPhase: true },
          { id: "b", text: "Result", phase: null, streamed: true },
          { id: "c", text: "Checking", omitPhase: true },
        ]),
        undefined,
        undefined,
        undefined,
        (method) =>
          method === "item/completed" && ++completions === 2
            ? Deferred.succeed(beforeCompletion, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
              )
            : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-phaseless-replies"),
          text: "Reply with the requested recovery marker.",
        }),
      );
      yield* Deferred.await(beforeCompletion);
      yield* TestClock.adjust("50 millis");
      yield* Deferred.succeed(release, undefined);
      yield* harness.firstTerminal;
      assert.deepEqual(
        assistantMessages(harness.events).map(({ message }) => message.text),
        ["Checking", "Result", "Checking"],
      );
      assert.isTrue(
        assistantTurnItems(harness.events).some((item) => item.streaming && item.text === "Result"),
      );
    }).pipe(Effect.provide(replyLayers)),
  );

  it.effect("suppresses a later streamed duplicate final answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-streamed-duplicate-final", [
          { id: "answer-original", text: "CODEX_RECOVERY_OK" },
          {
            id: "answer-duplicate",
            text: "CODEX_RECOVERY_OK",
            streamed: true,
            completionDelayMs: 100,
          },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-streamed-duplicate-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => assistantMessages(harness.events).length === 1, "original answer");
        yield* Effect.yieldNow;
        yield* TestClock.adjust("50 millis");
        yield* Effect.yieldNow;

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["CODEX_RECOVERY_OK"],
        );

        yield* TestClock.adjust("50 millis");
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");
        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["CODEX_RECOVERY_OK"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("buffers an overlapping later final stream until duplicate detection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-overlapping-duplicate-final";
        const nativeThreadId = `native-${scenario}-thread`;
        const nativeTurnId = `native-${scenario}-turn`;
        const answerItem = (id: string, text: string) => ({
          type: "agentMessage" as const,
          id,
          text,
          phase: "final_answer" as const,
          memoryCitation: null,
        });
        const transcript = makeCodexReplayTranscript({
          scenario,
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt: "Reply with the requested recovery marker.",
            }),
            ...["answer-overlap-original", "answer-overlap-duplicate"].flatMap(
              (itemId, index): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
                {
                  type: "emit_inbound",
                  label: `item/started/${itemId}`,
                  frame: {
                    method: "item/started",
                    params: {
                      item: answerItem(itemId, ""),
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      startedAtMs: 1782622440500 + index,
                    },
                  },
                },
                {
                  type: "emit_inbound",
                  label: `item/agentMessage/delta/${itemId}`,
                  frame: {
                    method: "item/agentMessage/delta",
                    params: {
                      threadId: nativeThreadId,
                      turnId: nativeTurnId,
                      itemId,
                      delta: "CODEX_RECOVERY_OK",
                    },
                  },
                },
              ],
            ),
            {
              type: "emit_inbound",
              label: "item/completed/answer-overlap-original",
              afterMs: 100,
              frame: {
                method: "item/completed",
                params: {
                  item: answerItem("answer-overlap-original", "CODEX_RECOVERY_OK"),
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1782622441000,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "item/completed/answer-overlap-duplicate",
              frame: {
                method: "item/completed",
                params: {
                  item: answerItem("answer-overlap-duplicate", "CODEX_RECOVERY_OK"),
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1782622441001,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-overlapping-duplicate-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("50 millis");
        yield* Effect.yieldNow;

        assert.equal(new Set(assistantTurnItems(harness.events).map((item) => item.id)).size, 1);

        yield* TestClock.adjust("50 millis");
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");
        assert.equal(
          new Set(assistantMessages(harness.events).map((event) => event.message.id)).size,
          1,
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("preserves a sole empty final answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-sole-empty-final", [
          { id: "answer-empty", text: "" },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-sole-empty-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          [""],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("suppresses a second empty final answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-duplicate-empty-final", [
          { id: "answer-empty-original", text: "" },
          { id: "answer-empty-duplicate", text: "" },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-duplicate-empty-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          [""],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("preserves an empty final answer when only commentary preceded it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-commentary-then-empty-final", [
          { id: "answer-commentary", text: "Working on it.", phase: "commentary" },
          { id: "answer-empty", text: "" },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-commentary-then-empty-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["Working on it.", ""],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("suppresses an empty final answer after a non-empty unknown-phase answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-unknown-non-empty-then-empty-final", [
          { id: "answer-non-empty", text: "CODEX_RECOVERY_OK", phase: null },
          { id: "answer-empty", text: "" },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-unknown-non-empty-then-empty-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["CODEX_RECOVERY_OK"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("suppresses a trailing empty answer with an omitted phase", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-final-then-empty-unknown", [
          { id: "answer-non-empty", text: "CODEX_RECOVERY_OK" },
          { id: "answer-empty", text: "", omitPhase: true },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-final-then-empty-unknown"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["CODEX_RECOVERY_OK"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("keeps a later non-empty final answer after an initial empty final answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcript = finalAnswerTranscript("codex-empty-then-non-empty-final", [
          { id: "answer-empty", text: "" },
          { id: "answer-non-empty", text: "CODEX_RECOVERY_OK" },
        ]);
        const harness = yield* makeCodexReplayHarness(transcript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-empty-then-non-empty-final"),
            text: "Reply with the requested recovery marker.",
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");

        assert.deepEqual(
          assistantMessages(harness.events).map((event) => event.message.text),
          ["", "CODEX_RECOVERY_OK"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const BG_SCENARIO = "codex-bg-exec-wake";
  const BG_NATIVE_THREAD = "native-codex-bg-thread";
  const BG_NATIVE_TURN = "native-codex-bg-turn";
  const BG_COMMAND_ITEM = "call-codex-bg-command";
  const BG_COMMAND = "sleep 20 && echo CODEX_BG_WAKE_DONE";
  const BG_PROMPT = "Start the sleep in the background and reply STARTED.";

  const backgroundCommandItem = (status: "inProgress" | "completed"): Record<string, unknown> => ({
    type: "commandExecution",
    id: BG_COMMAND_ITEM,
    command: BG_COMMAND,
    cwd: "/workspace",
    processId: "4242",
    source: "unifiedExecStartup",
    status,
    commandActions: [{ type: "unknown", command: BG_COMMAND }],
    aggregatedOutput: status === "completed" ? "CODEX_BG_WAKE_DONE\n" : null,
    exitCode: status === "completed" ? 0 : null,
    durationMs: status === "completed" ? 25_000 : null,
  });

  it.effect("keeps a new Codex process under a completed call id and ignores replayed starts", () =>
    Effect.gen(function* () {
      const notification = (method: string, params: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label: method,
        frame: {
          method,
          params: { threadId: BG_NATIVE_THREAD, turnId: BG_NATIVE_TURN, ...params },
        },
      });
      const start = (processId: string | null, startedAtMs: number) =>
        notification("item/started", {
          startedAtMs,
          item: { ...backgroundCommandItem("inProgress"), processId },
        });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-reused-command-id",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: BG_NATIVE_THREAD,
              nativeTurnId: BG_NATIVE_TURN,
              prompt: BG_PROMPT,
            }),
            start("4242", 1782622440500),
            notification("item/completed", {
              item: backgroundCommandItem("completed"),
              completedAtMs: 1782622440600,
            }),
            start(null, 1782622440650),
            notification("item/completed", {
              item: {
                ...backgroundCommandItem("completed"),
                processId: "4244",
                aggregatedOutput: "No initial handle",
              },
              completedAtMs: 1782622440660,
            }),
            start("4243", 1782622440700),
            start("4242", 1782622440500),
            start("4244", 1782622440650),
            // Seed 1410006. The replay carries the process id that only the
            // completion knew. It still belongs to the row without a handle.
            notification("item/completed", {
              item: {
                ...backgroundCommandItem("completed"),
                processId: "4244",
                aggregatedOutput: "No initial handle",
              },
              completedAtMs: 1782622440660,
            }),
            notification("item/commandExecution/outputDelta", {
              itemId: BG_COMMAND_ITEM,
              delta: "Second output",
            }),
            notification("turn/completed", {
              turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "interrupted" }),
            }),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-reused-command-id"),
          text: BG_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      const commands = new Map<string, string>();
      const starts: number[] = [];
      for (const event of harness.events) {
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
          continue;
        const item = event.turnItem;
        if (item.status === "running" && item.startedAt)
          starts.push(item.startedAt.epochMilliseconds);
        commands.set(item.id, `${item.status}:${item.output}`);
      }
      assert.deepEqual(starts, [1782622440500, 1782622440650, 1782622440700]);
      assert.deepEqual(
        [...commands.values()],
        [
          "completed:CODEX_BG_WAKE_DONE\n",
          "completed:No initial handle",
          "interrupted:Second output",
        ],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect(
    "keeps two handleless Codex commands under a repeated call id and closes the matching process when both run",
    () =>
      Effect.gen(function* () {
        const notification = (method: string, params: Record<string, unknown>) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: {
            method,
            params: { threadId: BG_NATIVE_THREAD, turnId: BG_NATIVE_TURN, ...params },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-reused-handleless-and-concurrent",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: BG_NATIVE_THREAD,
                nativeTurnId: BG_NATIVE_TURN,
                prompt: BG_PROMPT,
              }),
              // Two successive handleless commands reusing the same call id.
              notification("item/started", {
                startedAtMs: 1782622440500,
                item: {
                  ...backgroundCommandItem("inProgress"),
                  command: "echo first",
                  processId: null,
                },
              }),
              notification("item/completed", {
                item: {
                  ...backgroundCommandItem("completed"),
                  command: "echo first",
                  processId: null,
                  aggregatedOutput: "first",
                },
                completedAtMs: 1782622440550,
              }),
              notification("item/started", {
                startedAtMs: 1782622440600,
                item: {
                  ...backgroundCommandItem("inProgress"),
                  command: "echo second",
                  processId: null,
                },
              }),
              // A concurrent command with an explicit processId under the same call id.
              notification("item/started", {
                startedAtMs: 1782622440650,
                item: {
                  ...backgroundCommandItem("inProgress"),
                  command: "echo third",
                  processId: "4245",
                },
              }),
              // Completing process 4245 must close third, not second.
              notification("item/completed", {
                item: {
                  ...backgroundCommandItem("completed"),
                  command: "echo third",
                  processId: "4245",
                  aggregatedOutput: "third",
                },
                completedAtMs: 1782622440700,
              }),
              // A duplicate completion of 4245 must not fall back and close second.
              notification("item/completed", {
                item: {
                  ...backgroundCommandItem("completed"),
                  command: "echo third",
                  processId: "4245",
                  aggregatedOutput: "third",
                },
                completedAtMs: 1782622440705,
              }),
              // Output arriving after third finished still lands on still-running second.
              notification("item/commandExecution/outputDelta", {
                itemId: BG_COMMAND_ITEM,
                delta: "second-out",
              }),
              // Replayed start of the already-completed first handleless command is ignored.
              notification("item/started", {
                startedAtMs: 1782622440500,
                item: {
                  ...backgroundCommandItem("inProgress"),
                  command: "echo first",
                  processId: null,
                },
              }),
              notification("turn/completed", {
                turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "interrupted" }),
              }),
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-reused-handleless-concurrent"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const commands = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
            continue;
          const item = event.turnItem;
          commands.set(item.id, `${item.input}:${item.status}:${item.output ?? ""}`);
        }
        assert.deepEqual(
          [...commands.values()],
          [
            "echo first:completed:first",
            "echo second:interrupted:second-out",
            "echo third:completed:third",
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  const backgroundExecTranscript = makeCodexReplayTranscript({
    scenario: BG_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: BG_NATIVE_THREAD,
        nativeTurnId: BG_NATIVE_TURN,
        prompt: BG_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: backgroundCommandItem("inProgress"),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-bg",
              text: "STARTED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: BG_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-late",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: backgroundCommandItem("completed"),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            completedAtMs: 1782622465500,
          },
        },
      },
    ],
  });

  it.effect("ends the matching process when another start reuses its id without a handle", () =>
    Effect.gen(function* () {
      const completion = backgroundExecTranscript.entries.at(-1);
      assert(completion?.type === "emit_inbound");
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-overlapping-command-id",
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -3),
            {
              type: "emit_inbound",
              frame: {
                method: "item/started",
                params: {
                  item: { ...backgroundCommandItem("inProgress"), command: "pwd", processId: null },
                  threadId: BG_NATIVE_THREAD,
                  turnId: BG_NATIVE_TURN,
                  startedAtMs: 1782622441000,
                },
              },
            },
            { ...completion, afterMs: 0 },
            backgroundExecTranscript.entries.at(-2)!,
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-overlapping-command-id"),
          text: BG_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      const items = new Map<string, string>();
      for (const event of harness.events) {
        if (event.type === "turn_item.updated" && event.turnItem.type === "command_execution")
          items.set(event.turnItem.id, `${event.turnItem.input}:${event.turnItem.status}`);
      }
      assert.deepEqual([...items.values()], [`${BG_COMMAND}:completed`, "pwd:interrupted"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("scopes command row keys to each thread when two threads reuse turn and call ids", () =>
    Effect.gen(function* () {
      const runInThread = Effect.fnUntraced(function* (threadId: ThreadId, attemptId: string) {
        const harness = yield* makeCodexReplayHarness(backgroundExecTranscript);
        const providerThread: OrchestrationV2ProviderThread = {
          ...harness.providerThread,
          appThreadId: threadId,
        };
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(attemptId),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        return harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
            ? [event.turnItem]
            : [],
        );
      });
      const first = yield* runInThread(ThreadId.make("thread-codex-scope-1"), "attempt-scope-1");
      const second = yield* runInThread(ThreadId.make("thread-codex-scope-2"), "attempt-scope-2");
      assert.isAbove(first.length, 0);
      assert.isAbove(second.length, 0);
      assert.notEqual(first[0]!.id, second[0]!.id);
      assert.notEqual(first[0]!.nodeId, second[0]!.nodeId);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  const overlapCases = [
    "late",
    "omitted",
    "replayed",
    "reversed",
    "delta",
    "promoted",
    "replayed-omitted",
    "reformatted",
    "missing-start",
    "replayed-missing-start",
    "provisional",
    "provisional-omitted",
  ] as const;
  it.effect.each(overlapCases)(
    "keeps overlapping executions distinct through late results and replays (%s)",
    (variant) =>
      Effect.gen(function* () {
        const notify = (method: string, fields: object) => ({
          type: "emit_inbound" as const,
          frame: {
            method,
            params: { threadId: BG_NATIVE_THREAD, turnId: BG_NATIVE_TURN, ...fields },
          },
        });
        const start = (processId: string | null, startedAtMs: number, command = BG_COMMAND) =>
          notify("item/started", {
            startedAtMs,
            item: { ...backgroundCommandItem("inProgress"), command, processId },
          });
        const end = (processId: string | null, aggregatedOutput: string, command = BG_COMMAND) =>
          notify("item/completed", {
            completedAtMs: 1782622440800,
            item: { ...backgroundCommandItem("completed"), command, processId, aggregatedOutput },
          });
        const turnEnd = (status: "completed" | "interrupted") =>
          notify("turn/completed", { turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status }) });
        const first = 1782622440500;
        const second = 1782622440600;
        const snapshot = notify("turn/completed", {
          turn: {
            ...makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "completed" }),
            itemsView: "full",
            items: [
              backgroundCommandItem("inProgress"),
              { ...backgroundCommandItem("inProgress"), processId: "4243" },
            ],
          },
        });
        const scenarios = {
          late: [
            start(null, first),
            start(null, second),
            snapshot,
            end("4242", "first"),
            end("4243", "second"),
          ],
          omitted: [
            start("4242", first),
            start("4243", second),
            end("4243", "second"),
            end(null, "first"),
            turnEnd("completed"),
          ],
          replayed: [
            start(null, first),
            end("4242", "first"),
            start(null, second),
            end("4242", "first"),
            end(null, "second"),
            turnEnd("completed"),
          ],
          reversed: [
            start(null, first),
            start(null, second, "pwd"),
            end("4242", "first"),
            end(null, "second", "pwd"),
            turnEnd("completed"),
          ],
          delta: [
            start("4242", first),
            start("4243", second),
            end("4243", "second"),
            notify("item/commandExecution/outputDelta", {
              itemId: BG_COMMAND_ITEM,
              delta: "first",
            }),
            turnEnd("interrupted"),
          ],
          reformatted: [
            start("4242", first, "pwd"),
            end(null, "first", "/bin/sh -c pwd"),
            start("4243", second),
            end("4243", "second"),
            turnEnd("completed"),
          ],
          // Codex sometimes sends only the second result while the first process runs on.
          "missing-start": [
            start("4242", first),
            end(null, "second", "/bin/bash -lc 'pwd'"),
            turnEnd("completed"),
            { ...end(null, "first"), afterMs: 30_000 },
          ],
          "replayed-missing-start": [
            start("4242", first),
            end(null, "second", "pwd"),
            end(null, "first"),
            end(null, "second", "pwd"),
            turnEnd("completed"),
          ],
          "replayed-omitted": [
            start(null, first, "pwd"),
            start("4243", second),
            end(null, "first", "pwd"),
            end(null, "first", "pwd"),
            end("4243", "second"),
            turnEnd("completed"),
          ],
          provisional: [
            start(null, first, "pwd"),
            start("4243", second),
            turnEnd("completed"),
            end("4242", "first", "pwd"),
            end("4243", "second"),
          ],
          "provisional-omitted": [
            start(null, first, "pwd"),
            start("4243", second),
            turnEnd("completed"),
            end(null, "first", "pwd"),
            end("4243", "second"),
          ],
          promoted: [
            start(null, first),
            start("4242", first),
            end("4242", "first"),
            start("4243", second),
            end("4243", "second"),
            turnEnd("completed"),
          ],
        };
        const firstDone = yield* Deferred.make<string>();
        const done = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `codex-overlap-${variant}`,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: BG_NATIVE_THREAD,
                nativeTurnId: BG_NATIVE_TURN,
                prompt: BG_PROMPT,
              }),
              ...scenarios[variant],
            ],
          }),
          (event) => {
            if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
              return Effect.void;
            if (event.turnItem.output === "first")
              return Deferred.succeed(firstDone, event.turnItem.id);
            return event.turnItem.output === "second"
              ? Deferred.succeed(done, undefined)
              : Effect.void;
          },
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-overlap"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        if (variant === "missing-start") {
          assert.isTrue(yield* harness.hasPendingBackgroundWork);
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(firstDone);
        }
        if (variant === "late" || variant.startsWith("provisional")) {
          const firstId = yield* Deferred.await(firstDone);
          const initial = harness.events.find(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
          );
          assert.equal(
            firstId,
            initial?.type === "turn_item.updated" ? initial.turnItem.id : undefined,
          );
          yield* Deferred.await(done);
        }
        const rows = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type === "turn_item.updated" && event.turnItem.type === "command_execution") {
            const item = event.turnItem;
            rows.set(item.id, `${item.status}:${item.output}`);
          }
        }
        assert.deepEqual(
          [...rows.values()],
          [variant === "delta" ? "interrupted:first" : "completed:first", "completed:second"],
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each([
    {
      name: "neither command announced a start",
      result: [null, "date"],
      finished: true,
      reused: false,
      noStart: true,
      rows: ["pwd:completed:old", "date:completed:result"],
    },
    {
      name: "the same command again, neither with a start",
      result: [null, "pwd"],
      finished: true,
      reused: false,
      noStart: true,
      rows: ["pwd:completed:old", "pwd:completed:result"],
    },
    {
      name: "another command under a finished id",
      result: [null, "date"],
      finished: true,
      reused: false,
      rows: ["pwd:completed:old", "date:completed:result"],
    },
    {
      name: "an old result replayed while the same command runs again",
      result: [null, "date"],
      finished: true,
      reused: false,
      repeat: true,
      rows: ["pwd:completed:old", "date:completed:result", "date:completed:again"],
    },
    {
      name: "a third command under an id used twice",
      result: [null, "date"],
      finished: false,
      reused: true,
      rows: ["pwd:interrupted:", "ls:completed:list", "date:completed:result"],
    },
    {
      name: "a changed shell wrapper under an id used twice",
      result: [null, "/bin/bash -lc 'pwd'"],
      finished: false,
      reused: true,
      rows: ["/bin/bash -lc 'pwd':completed:result", "ls:completed:list"],
    },
    {
      name: "a changed shell wrapper and a new handle under an id used twice",
      result: ["4242", "/bin/bash -lc 'pwd'"],
      finished: false,
      reused: true,
      rows: ["/bin/bash -lc 'pwd':completed:result", "ls:completed:list"],
    },
    {
      name: "a replay under an id used twice",
      result: [null, "/bin/bash -lc 'pwd'"],
      finished: true,
      reused: true,
      rows: ["pwd:completed:old", "ls:completed:list"],
    },
  ] as const)("gives the result of a command without a start its own row: $name", (example) =>
    Effect.gen(function* () {
      let at = 1782622440500;
      const notify = (method: string, fields: object) => ({
        type: "emit_inbound" as const,
        frame: {
          method,
          params: { threadId: BG_NATIVE_THREAD, turnId: BG_NATIVE_TURN, ...fields },
        },
      });
      const start = (processId: string | null, command: string) =>
        notify("item/started", {
          startedAtMs: (at += 100),
          item: { ...backgroundCommandItem("inProgress"), command, processId },
        });
      const end = (processId: string | null, command: string, aggregatedOutput: string) =>
        notify("item/completed", {
          completedAtMs: (at += 100),
          item: { ...backgroundCommandItem("completed"), command, processId, aggregatedOutput },
        });
      const result = end(example.result[0], example.result[1], "result");
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-result-without-start",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: BG_NATIVE_THREAD,
              nativeTurnId: BG_NATIVE_TURN,
              prompt: BG_PROMPT,
            }),
            ...("noStart" in example ? [] : [start(null, "pwd")]),
            ...(example.finished ? [end(null, "pwd", "old")] : []),
            ...(example.reused ? [start("4299", "ls")] : []),
            result,
            ...("repeat" in example ? [start("4200", "date")] : []),
            result,
            ...("repeat" in example ? [end("4200", "date", "again")] : []),
            ...(example.reused ? [end("4299", "ls", "list")] : []),
            backgroundExecTranscript.entries.at(-2)!,
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-result-without-start"),
          text: BG_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      const rows = new Map<string, string>();
      for (const event of harness.events) {
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
          continue;
        const { id, input, status, output } = event.turnItem;
        rows.set(id, `${input}:${status}:${output ?? ""}`);
      }
      assert.deepEqual([...rows.values()], [...example.rows]);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  const startWithoutHandle = () => {
    const start = backgroundExecTranscript.entries.findIndex(
      (e) => e.type === "emit_inbound" && e.label === "item/started/command",
    );
    return [
      ...backgroundExecTranscript.entries.slice(0, start),
      {
        type: "emit_inbound",
        frame: {
          method: "item/started",
          params: {
            item: { ...backgroundCommandItem("inProgress"), processId: null },
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
    ] as const;
  };

  it.effect.each(["both", "start", "end", "neither"])(
    "ends the matching command when another start reuses its id (first command has handle at %s)",
    (handle) =>
      Effect.gen(function* () {
        const completion = backgroundExecTranscript.entries.at(-1);
        assert(completion?.type === "emit_inbound");
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-overlapping-command-id",
            entries: [
              ...(handle === "both" || handle === "start"
                ? backgroundExecTranscript.entries.slice(0, -3)
                : startWithoutHandle()),
              {
                type: "emit_inbound",
                frame: {
                  method: "item/started",
                  params: {
                    item: {
                      ...backgroundCommandItem("inProgress"),
                      command: "pwd",
                      processId: null,
                    },
                    threadId: BG_NATIVE_THREAD,
                    turnId: BG_NATIVE_TURN,
                    startedAtMs: 1782622441000,
                  },
                },
              },
              handle === "both" || handle === "end"
                ? { ...completion, afterMs: 0 }
                : {
                    type: "emit_inbound",
                    frame: {
                      method: "item/completed",
                      params: {
                        item: { ...backgroundCommandItem("completed"), processId: null },
                        threadId: BG_NATIVE_THREAD,
                        turnId: BG_NATIVE_TURN,
                        completedAtMs: 1782622442000,
                      },
                    },
                  },
              backgroundExecTranscript.entries.at(-2)!,
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-overlapping-command-id"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        const items = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type === "turn_item.updated" && event.turnItem.type === "command_execution")
            items.set(event.turnItem.id, `${event.turnItem.input}:${event.turnItem.status}`);
        }
        assert.deepEqual([...items.values()], [`${BG_COMMAND}:completed`, "pwd:interrupted"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  const commandSnapshot = (
    status: "inProgress" | "completed",
    turn: "completed" | "interrupted" | "failed" = "completed",
  ) =>
    ({
      type: "emit_inbound",
      frame: {
        method: "turn/completed",
        params: {
          threadId: BG_NATIVE_THREAD,
          turn: {
            ...makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: turn }),
            itemsView: "full",
            items: [backgroundCommandItem(status)],
          },
        },
      },
    }) as const;

  it.effect.each([
    { first: "4242", second: "4243", omitted: "both" },
    { first: "4242", second: null, omitted: "first" },
    { first: "4242", second: "4243", omitted: "second" },
    { first: "4242", second: "4243" },
    { first: null, second: "4243" },
    { first: null, second: null, omitted: "second" },
    { first: null, second: null, omitted: "first" },
    { first: null, second: null },
  ])("pairs snapshot exits ($first, $second, $omitted)", ({ first, second, omitted }) =>
    Effect.gen(function* () {
      const start = (processId: string | null, startedAtMs: number) => ({
        type: "emit_inbound" as const,
        frame: {
          method: "item/started",
          params: {
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            startedAtMs,
            item: { ...backgroundCommandItem("inProgress"), processId },
          },
        },
      });
      const completed = commandSnapshot("completed");
      const { params } = completed.frame;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-overlapping-snapshot",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: BG_NATIVE_THREAD,
              nativeTurnId: BG_NATIVE_TURN,
              prompt: BG_PROMPT,
            }),
            start(first, 1782622440500),
            start(second, 1782622440600),
            {
              ...completed,
              frame: {
                ...completed.frame,
                params: {
                  ...params,
                  turn: {
                    ...params.turn,
                    items: [
                      {
                        ...backgroundCommandItem("completed"),
                        processId: omitted === "both" || omitted === "first" ? null : "4242",
                        aggregatedOutput: "first",
                      },
                      {
                        ...backgroundCommandItem("completed"),
                        processId: omitted === "both" || omitted === "second" ? null : "4243",
                        aggregatedOutput: "second",
                      },
                    ],
                  },
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-snapshot"),
          text: BG_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      const rows = new Map<string, string>();
      for (const event of harness.events) {
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
          continue;
        const item = event.turnItem;
        rows.set(item.id, `${item.status}:${item.output}`);
      }
      assert.deepEqual([...rows.values()], ["completed:first", "completed:second"]);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect(
    "matches a handleless exit to the handleless command rather than a newer identical command with a handle",
    () =>
      Effect.gen(function* () {
        const start = (processId: string | null, startedAtMs: number) => ({
          type: "emit_inbound" as const,
          frame: {
            method: "item/started",
            params: {
              threadId: BG_NATIVE_THREAD,
              turnId: BG_NATIVE_TURN,
              startedAtMs,
              item: { ...backgroundCommandItem("inProgress"), processId },
            },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-handleless-exit-prefers-handleless",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: BG_NATIVE_THREAD,
                nativeTurnId: BG_NATIVE_TURN,
                prompt: BG_PROMPT,
              }),
              start(null, 1782622440500),
              start("4243", 1782622440600),
              {
                type: "emit_inbound",
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: BG_NATIVE_THREAD,
                    turnId: BG_NATIVE_TURN,
                    completedAtMs: 1782622440700,
                    item: {
                      ...backgroundCommandItem("completed"),
                      processId: null,
                      aggregatedOutput: "first-out",
                    },
                  },
                },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: BG_NATIVE_THREAD,
                    turnId: BG_NATIVE_TURN,
                    completedAtMs: 1782622440800,
                    item: {
                      ...backgroundCommandItem("completed"),
                      processId: "4243",
                      aggregatedOutput: "second-out",
                    },
                  },
                },
              },
              backgroundExecTranscript.entries.at(-2)!,
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-handleless-prefers-handleless"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const rows = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
            continue;
          rows.set(event.turnItem.id, `${event.turnItem.status}:${event.turnItem.output}`);
        }
        assert.deepEqual([...rows.values()], ["completed:first-out", "completed:second-out"]);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect(
    "pairs a handleless snapshot exit with the handleless row when another identical command keeps running with a handle",
    () =>
      Effect.gen(function* () {
        const start = (processId: string | null, startedAtMs: number) => ({
          type: "emit_inbound" as const,
          frame: {
            method: "item/started",
            params: {
              threadId: BG_NATIVE_THREAD,
              turnId: BG_NATIVE_TURN,
              startedAtMs,
              item: { ...backgroundCommandItem("inProgress"), processId },
            },
          },
        });
        const completed = commandSnapshot("completed");
        const { params } = completed.frame;
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-snapshot-handleless-prefers-handleless",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: BG_NATIVE_THREAD,
                nativeTurnId: BG_NATIVE_TURN,
                prompt: BG_PROMPT,
              }),
              start(null, 1782622440500),
              start("4243", 1782622440600),
              {
                ...completed,
                frame: {
                  ...completed.frame,
                  params: {
                    ...params,
                    turn: {
                      ...params.turn,
                      items: [
                        {
                          ...backgroundCommandItem("completed"),
                          processId: null,
                          aggregatedOutput: "first-out",
                        },
                      ],
                    },
                  },
                },
              },
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-snapshot-handleless-prefers-handleless"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const rows = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
            continue;
          rows.set(event.turnItem.id, `${event.turnItem.status}:${event.turnItem.output ?? ""}`);
        }
        assert.deepEqual([...rows.values()], ["completed:first-out", "running:"]);
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect(
    "matches a shell-wrapped completion with a newly supplied process handle to its unambiguous handleless start",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-wrapped-exit-with-handle",
            entries: [
              ...startWithoutHandle(),
              {
                type: "emit_inbound",
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: BG_NATIVE_THREAD,
                    turnId: BG_NATIVE_TURN,
                    completedAtMs: 1782622442000,
                    item: {
                      ...backgroundCommandItem("completed"),
                      processId: "4242",
                      command: `/bin/bash -lc ${JSON.stringify(BG_COMMAND)}`,
                      aggregatedOutput: "wrapped-out",
                    },
                  },
                },
              },
              backgroundExecTranscript.entries.at(-2)!,
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-wrapped-exit-with-handle"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const rows = new Map<string, string>();
        for (const event of harness.events) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
            continue;
          rows.set(event.turnItem.id, `${event.turnItem.status}:${event.turnItem.output}`);
        }
        assert.deepEqual([...rows.values()], ["completed:wrapped-out"]);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each([
    { status: "inProgress", started: true, turn: "completed" },
    { status: "completed", started: true, turn: "completed" },
    { status: "inProgress", started: false, turn: "completed" },
    { status: "completed", started: false, turn: "completed" },
    { status: "completed", started: true, turn: "interrupted" },
    { status: "completed", started: true, turn: "failed" },
  ] as const)(
    "uses the turn's command snapshot when only it has the process handle ($status, started $started, turn $turn)",
    ({ status, started, turn }) =>
      Effect.gen(function* () {
        const late = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `codex-command-snapshot-${status}`,
            entries: [
              ...(started ? startWithoutHandle() : startWithoutHandle().slice(0, -1)),
              commandSnapshot(status, turn),
              ...(status === "inProgress" ? backgroundExecTranscript.entries.slice(-1) : []),
            ],
          }),
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "completed"
              ? Deferred.succeed(late, undefined)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-command-snapshot"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        assert.equal(yield* harness.hasPendingBackgroundWork, status === "inProgress");
        if (status === "inProgress") {
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(late);
        }
        const items = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          items.map((item) => item.status),
          started || status === "inProgress" ? ["running", "completed"] : ["completed"],
        );
        assert.equal(items.at(-1)?.id, items[0]?.id);
        assert.equal(items.at(-1)?.output, "CODEX_BG_WAKE_DONE\n");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each([
    { retainContext: false, lateHandle: false },
    { retainContext: true, lateHandle: false },
    { retainContext: true, lateHandle: true },
  ])(
    "keeps commands interrupted after native thread closure (persistent tool: $retainContext, late handle: $lateHandle)",
    ({ retainContext, lateHandle }) =>
      Effect.gen(function* () {
        const notification = (method: string, params: unknown) => ({
          type: "emit_inbound" as const,
          label: method,
          frame: { method, params },
        });
        const monitor = (status: "inProgress" | "completed") =>
          notification(status === "inProgress" ? "item/started" : "item/completed", {
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            item: {
              type: "dynamicToolCall",
              id: "persistent-monitor",
              namespace: "grok",
              tool: "monitor",
              status,
              arguments: { persistent: true, command: "tail -f" },
            },
          });
        // Replies fence notification handling on the same protocol reader.
        const unsubscribe = (id: number, notifications: ReturnType<typeof notification>[] = []) => [
          {
            type: "expect_outbound" as const,
            label: `unsubscribe-${id}`,
            frame: { id, method: "thread/unsubscribe", params: { threadId: BG_NATIVE_THREAD } },
          },
          ...notifications,
          {
            type: "emit_inbound" as const,
            label: `unsubscribe-result-${id}`,
            frame: { id, result: { status: "notSubscribed" } },
          },
        ];
        const closed = notification("thread/closed", { threadId: BG_NATIVE_THREAD });
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-background-thread-closed-${retainContext}`,
          entries: [
            ...(lateHandle ? startWithoutHandle() : backgroundExecTranscript.entries.slice(0, -2)),
            ...(retainContext ? [monitor("inProgress")] : []),
            lateHandle ? commandSnapshot("inProgress") : backgroundExecTranscript.entries.at(-2)!,
            ...unsubscribe(4),
            ...unsubscribe(5, [notification("thread/closed", { threadId: "unrelated-thread" })]),
            ...unsubscribe(6, [closed]),
            ...unsubscribe(7, [
              closed,
              notification("item/completed", {
                threadId: BG_NATIVE_THREAD,
                turnId: BG_NATIVE_TURN,
                item: backgroundCommandItem("completed"),
              }),
              ...(retainContext ? [monitor("completed")] : []),
            ]),
          ],
        });
        const interrupted = yield* Deferred.make<void>();
        const monitorCompleted = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) => {
          if (event.type !== "turn_item.updated") return Effect.void;
          if (
            event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM &&
            event.turnItem.status === "interrupted"
          ) {
            return Deferred.succeed(interrupted, undefined);
          }
          return event.turnItem.nativeItemRef?.nativeId === "persistent-monitor" &&
            event.turnItem.status === "completed"
            ? Deferred.succeed(monitorCompleted, undefined)
            : Effect.void;
        });
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-thread-closed"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const unload = harness.runtime.unloadThread!({ providerThread: harness.providerThread });
        yield* unload;
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
        yield* unload;
        assert.isTrue(yield* harness.hasPendingBackgroundWork);
        yield* unload;
        assert.equal(yield* harness.hasPendingBackgroundWork, retainContext);
        yield* Deferred.await(interrupted);
        yield* unload;
        if (retainContext) yield* Deferred.await(monitorCompleted);
        assert.deepEqual(
          {
            items: harness.events.flatMap((event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
                ? [event.turnItem.status]
                : [],
            ),
            nodes: harness.events.flatMap((event) =>
              event.type === "node.updated" &&
              event.node.nativeItemRef?.nativeId === BG_COMMAND_ITEM
                ? [event.node.status]
                : [],
            ),
            roots: harness.terminalEvents().map((event) => event.status),
            continuations: harness.continuationRequests.length,
          },
          {
            items: ["running", "interrupted"],
            nodes: ["running", "interrupted"],
            roots: ["completed"],
            continuations: 0,
          },
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.isFalse(
          yield* harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect(
    "projects a post-settle background command completion and requests a continuation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeCodexReplayHarness(backgroundExecTranscript);
          const now = yield* DateTime.now;

          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-codex-bg-wake"),
              text: BG_PROMPT,
            }),
          );
          yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");
          assert.equal(harness.terminalEvents()[0]?.status, "completed");
          assert.isTrue(yield* harness.hasPendingBackgroundWork);
          assert.deepEqual(yield* harness.runtime.backgroundJobs!, [
            { command: true, startedAtMs: 1782622440500 },
          ]);
          assert.isTrue(
            yield* harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
          );
          assert.lengthOf(harness.continuationRequests, 0);
          const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");

          yield* TestClock.adjust("30 seconds");
          yield* awaitUntil(
            () => harness.continuationRequests.length === 1,
            "continuation request",
          );
          const request = harness.continuationRequests[0];
          assert.equal(request?.threadId, harness.threadId);
          assert.equal(request?.providerThreadId, harness.providerThread.id);
          assert.equal(request?.driver, CodexAdapterV2.CODEX_DRIVER_KIND);
          assert.equal(request?.delivery, "message_text");
          assert.deepEqual(request?.notification, {
            source: { kind: "command" },
            outcome: "completed",
            summary: `Command "${BG_COMMAND}" finished (exit 0)`,
            detail: BG_COMMAND,
          });
          assert.equal(
            request?.detail,
            `Background command completed (exit 0): ${BG_COMMAND}\n\n` +
              "Output tail:\nCODEX_BG_WAKE_DONE",
          );

          const lateCommandUpdateIndex = () =>
            harness.events.findIndex(
              (event, index) =>
                index > terminalIndex &&
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.status === "completed" &&
                event.turnItem.output === "CODEX_BG_WAKE_DONE\n" &&
                event.turnItem.exitCode === 0,
            );
          yield* awaitUntil(
            () => lateCommandUpdateIndex() > terminalIndex,
            "post-settle command projection",
          );
          assert.lengthOf(harness.terminalEvents(), 1);
          assert.isFalse(yield* harness.hasPendingBackgroundWork);

          // Pass the actual Codex offer through the continuation worker. Keep
          // SQLite alive across two orchestrators but drop all process state.
          const databaseLayer = Layer.succeedContext(
            yield* Layer.build(SqlitePersistence.layerMemory),
          );
          const server = (recoverOnStartup: boolean) =>
            ProviderReplayHarness.layerWithRegistry(
              { name: "codex-queued-command" },
              CodexAdapterV2Testkit.layer({ transcript: backgroundExecTranscript }),
              {
                databaseLayer,
                runEffectWorker: recoverOnStartup,
                runContinuationWorker: true,
                recoverOnStartup,
                continueThreadsAfterServerUpdate: false,
              },
            );
          const threadId = request!.threadId;
          const queued = yield* Effect.gen(function* () {
            const engine = yield* Orchestrator.OrchestratorV2;
            yield* engine.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create:exit"),
              threadId,
              projectId: ProjectId.make("project:exit"),
              title: "Command exit",
              modelSelection: CODEX_TEST_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* engine.dispatch({
              type: "message.dispatch",
              threadId,
              commandId: CommandId.make("send:busy"),
              messageId: MessageId.make("message:busy"),
              text: "Busy",
              createdBy: "user",
              creationSource: "web",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            yield* (yield* ProviderContinuationRequests.ProviderContinuationRequests).offer(
              request!,
            );
            yield* engine.streamStoredEventsFrom({ threadId, eventType: "run.created" }).pipe(
              Stream.filter(
                ({ event }) => event.type === "run.created" && event.payload.status === "queued",
              ),
              Stream.take(1),
              Stream.runDrain,
            );
            return (yield* engine.getThreadProjection(threadId)).runs.find(
              (r) => r.status === "queued",
            )!;
          }).pipe(Effect.provide(Layer.merge(server(false), ProviderContinuationRequests.layer)));
          yield* Effect.gen(function* () {
            const engine = yield* Orchestrator.OrchestratorV2;
            const recovered = yield* engine.getThreadProjection(threadId);
            assert.equal(recovered.runs.find((r) => r.id === queued.id)?.status, "queued");
            const message = recovered.messages.find((m) => m.id === queued.userMessageId);
            assert.equal(message?.creationSource, "server");
            assert.equal(message?.text, request!.detail);
            assert.equal(recovered.runs[0]?.status, "cancelled");
            assert.deepEqual(
              recovered.runs
                .filter((r) => r.userMessageId === queued.userMessageId)
                .map((r) => [r.id, r.queueHeld === true]),
              [[queued.id, false]],
            );
          }).pipe(Effect.provide(server(true)));
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each([
    { scenario: "unrelated", live: false, lastPage: { nextCursor: null } },
    { scenario: "live", live: true, lastPage: { nextCursor: null } },
    { scenario: "omitted", live: true, lastPage: {} },
    { scenario: "repeated", live: false, lastPage: { nextCursor: "second" } },
  ])(
    "only counts the tracked command's live terminal as proof of life ($scenario)",
    ({ scenario, live, lastPage }) =>
      Effect.gen(function* () {
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-check-terminal-${scenario}`,
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -1),
            ...[4, 5].flatMap((id) => [
              {
                type: "expect_outbound" as const,
                frame: {
                  id,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: BG_NATIVE_THREAD, ...(id === 5 ? { cursor: "second" } : {}) },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: {
                  id,
                  result: {
                    data: [{ processId: live && id === 5 ? "4242" : "unrelated" }],
                    ...(id === 4 ? { nextCursor: "second" } : lastPage),
                  },
                },
              },
            ]),
          ],
        });
        let pages = 0;
        const harness = yield* makeCodexReplayHarness(transcript, undefined, (method) =>
          Effect.sync(() => {
            if (method === "thread/backgroundTerminals/list") pages++;
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-live-terminal"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        assert.equal(yield* harness.runtime.hasLiveBackgroundProcess!, live);
        assert.equal(pages, 2);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  // "thread_unloaded": the thread was settled, so T3 unsubscribed and Codex
  // unloaded it (killing its terminals) before Stop arrived.
  const backgroundStopCases = [true, false, "still_running", "thread_unloaded"] as const;
  const makeBackgroundStopTranscript = (terminated: (typeof backgroundStopCases)[number]) => {
    const stillRunning = terminated === "still_running";
    return makeCodexReplayTranscript({
      scenario: `codex-bg-stop-${terminated}`,
      entries: [
        ...backgroundExecTranscript.entries.slice(0, -1),
        {
          type: "expect_outbound",
          label: "terminate-background-command",
          frame: {
            id: 4,
            method: "thread/backgroundTerminals/terminate",
            params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
          },
        },
        {
          type: "emit_inbound",
          label: "terminate-background-command",
          frame:
            terminated === "thread_unloaded"
              ? {
                  id: 4,
                  error: { code: -32600, message: `thread not found: ${BG_NATIVE_THREAD}` },
                }
              : { id: 4, result: { terminated: terminated === true } },
        },
        ...(terminated === false || stillRunning
          ? [
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 5,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: BG_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: {
                  id: 5,
                  result: { data: stillRunning ? [{ processId: "4242" }] : [], nextCursor: null },
                },
              },
            ]
          : []),
        ...(stillRunning
          ? [
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 6,
                  method: "thread/backgroundTerminals/terminate",
                  params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 6, result: { terminated: false } },
              },
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 7,
                  method: "thread/backgroundTerminals/list",
                  params: { threadId: BG_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 7, result: { data: [{ processId: "4242" }], nextCursor: null } },
              },
              {
                type: "expect_outbound" as const,
                frame: {
                  id: 8,
                  method: "thread/backgroundTerminals/terminate",
                  params: { threadId: BG_NATIVE_THREAD, processId: "4242" },
                },
              },
              {
                type: "emit_inbound" as const,
                frame: { id: 8, result: { terminated: true } },
              },
            ]
          : []),
        backgroundExecTranscript.entries.at(-1)!,
      ],
    });
  };

  it.effect.each(backgroundStopCases)(
    "stops a command after root completion when termination returns %s",
    (terminated) => {
      const stillRunning = terminated === "still_running";
      const transcript = makeBackgroundStopTranscript(terminated);
      return Effect.scoped(
        Effect.gen(function* () {
          const stopped = yield* Deferred.make<void>();
          const harness = yield* makeCodexReplayHarness(transcript, (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "interrupted"
              ? Deferred.succeed(stopped, undefined)
              : Effect.void,
          );
          const now = yield* DateTime.now;
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-codex-bg-stop"),
              text: BG_PROMPT,
            }),
          );
          yield* harness.firstTerminal;
          const terminal = harness.terminalEvents()[0]!;
          assert.equal(terminal.status, "completed");
          assert.isTrue(yield* harness.hasPendingBackgroundWork);
          assert.isFalse(
            yield* harness.runtime.hasPendingBackgroundWorkForThread!({
              ...harness.providerThread,
              id: ProviderThreadId.make("unrelated-provider-thread"),
            }),
          );
          if (stillRunning) {
            const failed = yield* harness.runtime
              .interruptTurn({
                providerThread: harness.providerThread,
                providerTurnId: terminal.providerTurnId,
                requestRuntimeRestart: true,
              })
              .pipe(Effect.exit);
            assert.equal(failed._tag, "Failure");
            assert.isTrue(yield* harness.hasPendingBackgroundWork);
          }
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: stillRunning
              ? ProviderTurnId.make("later-completed-turn")
              : terminal.providerTurnId,
            requestRuntimeRestart: true,
          });
          yield* Deferred.await(stopped);
          assert.isFalse(yield* harness.hasPendingBackgroundWork);
          assert.lengthOf(harness.terminalEvents(), 1);
          assert.equal(harness.terminalEvents()[0]?.status, "completed");
          assert.lengthOf(harness.continuationRequests, 0);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      );
    },
  );
  it.effect("interrupts a completed run's background command through orchestration", () => {
    const transcript = makeBackgroundStopTranscript(true);
    return Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-stop-workspace-" });
        const localTranscript = yield* decodeReplayTranscriptJson(
          (yield* encodeReplayTranscriptJson(transcript)).replaceAll(
            yield* encodeStringJson("/workspace"),
            yield* encodeStringJson(cwd),
          ),
        );
        const replayDriver = yield* CodexReplay.makeReplayDriver(
          withStdioServerReads(localTranscript),
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        assert.equal(
          Number(yield* spawner.exitCode(ChildProcess.make("git", ["init", "--quiet"], { cwd }))),
          0,
        );
        assert.equal(
          Number(
            yield* spawner.exitCode(
              ChildProcess.make(
                "git",
                [
                  "-c",
                  "user.name=Test",
                  "-c",
                  "user.email=test@example.com",
                  "commit",
                  "--allow-empty",
                  "--quiet",
                  "-m",
                  "Initial commit",
                ],
                { cwd },
              ),
            ),
          ),
          0,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:background-stop");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-background-stop"),
            threadId,
            projectId: ProjectId.make("project:background-stop"),
            title: "Background stop",
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const waiting = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) => event.type === "run.updated" && event.payload.status === "waiting",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-background-stop"),
            threadId,
            messageId: MessageId.make("message:background-stop"),
            text: BG_PROMPT,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          assert.isNull((yield* Ref.get(replayDriver.state)).failure);
          yield* Fiber.join(waiting);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run = projection.runs.at(-1)!;
          assert.equal(run.status, "completed");
          assert.equal(
            (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks?.length,
            1,
          );
          const stopped = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "command_execution" &&
                event.payload.status === "interrupted",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop-background-command"),
            threadId,
            runId: run.id,
          });
          yield* worker.drain();
          yield* Fiber.join(stopped);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "completed",
          );
          assert.deepEqual(
            (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
            [],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "codex-background-stop", runtimePolicyOverride: { cwd } },
              CodexAdapterV2Testkit.layer({
                transcript: localTranscript,
                driver: replayDriver,
              }),
              { runEffectWorker: false },
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  });

  // The app-server exits after the root turn, before sending item/completed.
  it.effect("ends a background command when its Codex process is gone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-stale-workspace-" });
        const staleTranscript = makeCodexReplayTranscript({
          scenario: "codex-bg-stop-untracked",
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -1),
            { type: "runtime_exit", status: "success" },
          ],
        });
        const localTranscript = yield* decodeReplayTranscriptJson(
          (yield* encodeReplayTranscriptJson(staleTranscript)).replaceAll(
            yield* encodeStringJson("/workspace"),
            yield* encodeStringJson(cwd),
          ),
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        for (const args of [
          ["init", "--quiet"],
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "--quiet",
            "-m",
            "Initial commit",
          ],
        ]) {
          assert.equal(Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }))), 0);
        }
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:background-stop-untracked");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-background-stop-untracked"),
            threadId,
            projectId: ProjectId.make("project:background-stop-untracked"),
            title: "Background stop untracked",
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const settled = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                (event.payload.status === "waiting" || event.payload.status === "completed"),
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-background-stop-untracked"),
            threadId,
            messageId: MessageId.make("message:background-stop-untracked"),
            text: BG_PROMPT,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          yield* Fiber.join(settled);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.turnItems.flatMap((item) =>
              item.type === "command_execution" ? [item.status] : [],
            ),
            ["interrupted"],
          );
          assert.equal(projection.runs.at(-1)?.status, "completed");
          assert.deepEqual(
            (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
            [],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "codex-background-stop-untracked", runtimePolicyOverride: { cwd } },
              CodexAdapterV2Testkit.layer({ transcript: withStdioServerReads(localTranscript) }),
              { runEffectWorker: false },
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  const PRE_SETTLE_SCENARIO = "codex-bg-exec-pre-settle";
  const PRE_SETTLE_NATIVE_THREAD = "native-codex-pre-settle-thread";
  const PRE_SETTLE_NATIVE_TURN = "native-codex-pre-settle-turn";

  const preSettleTranscript = makeCodexReplayTranscript({
    scenario: PRE_SETTLE_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: PRE_SETTLE_NATIVE_THREAD,
        nativeTurnId: PRE_SETTLE_NATIVE_TURN,
        prompt: BG_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: backgroundCommandItem("inProgress"),
            threadId: PRE_SETTLE_NATIVE_THREAD,
            turnId: PRE_SETTLE_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-pre-settle",
        frame: {
          method: "item/completed",
          params: {
            item: backgroundCommandItem("completed"),
            threadId: PRE_SETTLE_NATIVE_THREAD,
            turnId: PRE_SETTLE_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-pre-settle",
              text: "DONE",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: PRE_SETTLE_NATIVE_THREAD,
            turnId: PRE_SETTLE_NATIVE_TURN,
            completedAtMs: 1782622441500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: PRE_SETTLE_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: PRE_SETTLE_NATIVE_TURN, status: "completed" }),
          },
        },
      },
    ],
  });

  it.effect("does not request a continuation for a command that completes before settle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(preSettleTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-bg-pre-settle"),
            text: BG_PROMPT,
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.status === "completed" &&
                event.turnItem.exitCode === 0,
            ),
          "pre-settle command projection",
        );

        yield* TestClock.adjust("30 seconds");
        for (let attempt = 0; attempt < 100; attempt++) {
          yield* Effect.yieldNow;
        }
        assert.lengthOf(harness.continuationRequests, 0);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.lengthOf(harness.terminalEvents(), 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const INTERRUPT_SCENARIO = "codex-interrupt-mid-command";
  const INTERRUPT_NATIVE_THREAD = "native-codex-interrupt-thread";
  const INTERRUPT_NATIVE_TURN = "native-codex-interrupt-turn";
  const INTERRUPT_COMMAND_ITEM = "exec-codex-interrupt-command";
  const INTERRUPT_COMMAND_ITEM_TWO = "exec-codex-interrupt-command-two";
  const INTERRUPT_CHILD_COMMAND_ITEM = "exec-codex-interrupt-child-command";
  const INTERRUPT_CHILD_TIMEOUT_BOUNDARY_ITEM = "exec-codex-interrupt-child-timeout-boundary";
  const INTERRUPT_CHILD_NATIVE_THREAD = "native-codex-interrupt-child-thread";
  const INTERRUPT_CHILD_NATIVE_TURN = "native-codex-interrupt-child-turn";
  const INTERRUPT_LATE_CHILD_NATIVE_TURN = "native-codex-interrupt-late-child-turn";
  const INTERRUPT_LATE_CHILD_2_NATIVE_TURN = "native-codex-interrupt-late-child-2-turn";
  const INTERRUPT_TIMEOUT_BOUNDARY_ITEM = "exec-codex-interrupt-timeout-boundary";
  const INTERRUPT_TIMEOUT_LATE_ITEM = "exec-codex-interrupt-timeout-late";
  const INTERRUPT_COMMAND = "bash -c 'sleep 30; echo SHOULD_NOT_FINISH_CMD_INTERRUPT_FIXTURE'";
  const INTERRUPT_COMMAND_TWO = "bash -c 'sleep 20; echo SECOND_COMMAND'";
  const INTERRUPT_PROMPT = "Run a long foreground command and wait until interrupted.";

  const interruptCommandItem = (status: "inProgress" | "completed"): Record<string, unknown> => ({
    type: "commandExecution",
    id: INTERRUPT_COMMAND_ITEM,
    command: INTERRUPT_COMMAND,
    cwd: "/workspace",
    processId: "57680",
    source: "unifiedExecStartup",
    status,
    commandActions: [{ type: "unknown", command: INTERRUPT_COMMAND }],
    aggregatedOutput: status === "completed" ? "SHOULD_NOT_FINISH_CMD_INTERRUPT_FIXTURE\n" : null,
    exitCode: status === "completed" ? 0 : null,
    durationMs: status === "completed" ? 30_000 : null,
  });

  const interruptMidCommandTranscript = makeCodexReplayTranscript({
    scenario: INTERRUPT_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: INTERRUPT_NATIVE_THREAD,
        nativeTurnId: INTERRUPT_NATIVE_TURN,
        prompt: INTERRUPT_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: interruptCommandItem("inProgress"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/commandExecution/outputDelta",
        frame: {
          method: "item/commandExecution/outputDelta",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            itemId: INTERRUPT_COMMAND_ITEM,
            delta: "first\n10%\r100%\n",
          },
        },
      },
      // The start was replayed after the first output. Stop still needs that output.
      {
        type: "emit_inbound",
        label: "item/started/command-replayed",
        frame: {
          method: "item/started",
          params: {
            item: interruptCommandItem("inProgress"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt",
        frame: {
          id: 4,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt",
        frame: { id: 4, result: {} },
      },
      {
        type: "emit_inbound",
        label: "item/started/command-two-after-interrupt-response",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_COMMAND_ITEM_TWO,
              aggregatedOutput: "already printed\n",
              command: INTERRUPT_COMMAND_TWO,
              processId: "57681",
              commandActions: [{ type: "unknown", command: INTERRUPT_COMMAND_TWO }],
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440600,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/commandExecution/outputDelta/two",
        frame: {
          method: "item/commandExecution/outputDelta",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            itemId: INTERRUPT_COMMAND_ITEM_TWO,
            delta: "later output\n",
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_NATIVE_TURN,
              status: "interrupted",
            }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/one",
        frame: {
          id: 5,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57680" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/one",
        frame: { id: 5, result: { terminated: false } },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/list/after-false",
        frame: {
          id: 6,
          method: "thread/backgroundTerminals/list",
          params: { threadId: INTERRUPT_NATIVE_THREAD },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/list/after-false",
        frame: { id: 6, result: { data: [], nextCursor: null } },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/two",
        frame: {
          id: 7,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57681" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/two",
        frame: { id: 7, result: { terminated: true } },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-late",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: interruptCommandItem("completed"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            completedAtMs: 1782622465500,
          },
        },
      },
    ],
  });

  it.effect.each([
    "missing",
    "without a handle",
    "with a handle",
    "a reused id",
    "a wrapped command",
  ])("Stop reaches a command in the final snapshot when its start was %s", (start) =>
    Effect.gen(function* () {
      const threadId = INTERRUPT_NATIVE_THREAD;
      const turnId = INTERRUPT_NATIVE_TURN;
      const command = start === "a wrapped command" ? "pwd" : INTERRUPT_COMMAND;
      const item = {
        ...interruptCommandItem("inProgress"),
        command: start === "a wrapped command" ? "/bin/bash -lc 'pwd'" : command,
        aggregatedOutput: "working",
      };
      const previous = {
        ...interruptCommandItem("completed"),
        processId: "57679",
        command: "pwd",
        aggregatedOutput: "/workspace",
      };
      const notify = (method: string, params: object) => ({
        type: "emit_inbound" as const,
        frame: { method, params: { threadId, ...params } },
      });
      const prior =
        start === "a reused id"
          ? notify("item/completed", { turnId, completedAtMs: 1782622440200, item: previous })
          : notify("item/started", {
              turnId,
              startedAtMs: 1782622440500,
              item: {
                ...item,
                command,
                processId: start === "with a handle" ? "57680" : null,
                aggregatedOutput: null,
              },
            });
      const terminated: unknown[] = [];
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "stop-at-launch",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: threadId,
              nativeTurnId: turnId,
              prompt: INTERRUPT_PROMPT,
            }),
            ...(start === "missing" ? [] : [prior]),
            ...codexInterrupt(4, threadId, turnId),
            notify("turn/completed", {
              turn: {
                ...makeCodexReplayTurn({ id: turnId, status: "interrupted" }),
                itemsView: "full",
                items: start === "a reused id" ? [previous, item] : [item],
              },
            }),
            {
              type: "expect_outbound",
              frame: {
                id: 5,
                method: "thread/backgroundTerminals/terminate",
                params: { threadId, processId: "57680" },
              },
            },
            { type: "emit_inbound", frame: { id: 5, result: { terminated: true } } },
          ],
        }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/backgroundTerminals/terminate") terminated.push(params);
          }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("stop-at-launch"),
          text: INTERRUPT_PROMPT,
        }),
      );
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeTurnId: turnId,
        }),
        requestRuntimeRestart: true,
      });
      yield* harness.firstTerminal;
      assert.deepEqual(terminated, [{ threadId, processId: "57680" }]);
      const rows = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "command_execution" &&
        event.turnItem.status !== "running"
          ? [[event.turnItem.input, event.turnItem.status, event.turnItem.output]]
          : [],
      );
      assert.deepEqual(rows, [
        ...(start === "a reused id" ? [["pwd", "completed", previous.aggregatedOutput]] : []),
        [command, "interrupted", "working"],
      ]);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("contains commands that start before and after the interrupt response", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptMidCommandTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-mid-command"),
            text: INTERRUPT_PROMPT,
          }),
        );

        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.status === "running",
            ),
          "running command item",
        );

        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated",
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
        });

        yield* awaitUntil(() => harness.terminalEvents().length === 1, "interrupted terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");

        const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
        assert.isAtLeast(terminalIndex, 0);

        let lastCommandBeforeTerminal:
          | Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>
          | undefined;
        for (let index = 0; index < terminalIndex; index++) {
          const event = harness.events[index];
          if (event?.type === "turn_item.updated" && event.turnItem.type === "command_execution") {
            lastCommandBeforeTerminal = event;
          }
        }
        assert.isDefined(lastCommandBeforeTerminal);
        assert.equal(lastCommandBeforeTerminal.turnItem.status, "interrupted");
        assert.isNotNull(lastCommandBeforeTerminal.turnItem.completedAt);

        const interruptedCommandsBeforeTerminal = harness.events
          .slice(0, terminalIndex)
          .flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "interrupted"
              ? [event.turnItem.input]
              : [],
          )
          .sort();
        assert.deepEqual(
          interruptedCommandsBeforeTerminal,
          [INTERRUPT_COMMAND, INTERRUPT_COMMAND_TWO].sort(),
        );
        const interruptedOutput = harness.events
          .slice(0, terminalIndex)
          .flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "interrupted"
              ? [[event.turnItem.input, event.turnItem.output]]
              : [],
          );
        assert.deepEqual(interruptedOutput, [
          [INTERRUPT_COMMAND, "first\n100%\n"],
          [INTERRUPT_COMMAND_TWO, "already printed\nlater output\n"],
        ]);

        const interruptedCommandIndex = harness.events.findIndex(
          (event, index) =>
            index < terminalIndex &&
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "interrupted",
        );
        assert.isAbove(
          terminalIndex,
          interruptedCommandIndex,
          "command terminalization must precede turn.terminal",
        );

        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.lengthOf(harness.continuationRequests, 0);

        // Late provider item/completed after interrupt must not revive the card
        // or request a background-command wake continuation.
        yield* TestClock.adjust("30 seconds");
        for (let attempt = 0; attempt < 100; attempt++) {
          yield* Effect.yieldNow;
        }
        assert.lengthOf(harness.continuationRequests, 0);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.lengthOf(harness.terminalEvents(), 1);

        const postTerminalCommandUpdates = harness.events.filter(
          (event, index) =>
            index > terminalIndex &&
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution",
        );
        assert.lengthOf(
          postTerminalCommandUpdates,
          0,
          "late item/completed after interrupt must not project",
        );

        const commandUpdates = harness.events.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "turn_item.updated" }
          > => event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
        );
        assert.isAtLeast(commandUpdates.length, 2, "start + interrupt terminalization");
        assert.equal(commandUpdates[commandUpdates.length - 1]?.turnItem.status, "interrupted");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const interruptSubagentCommandTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-subagent-command",
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: INTERRUPT_NATIVE_THREAD,
        nativeTurnId: INTERRUPT_NATIVE_TURN,
        prompt: INTERRUPT_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/subAgentActivity-started",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "subAgentActivity",
              id: "call-codex-interrupt-subagent",
              kind: "started",
              agentThreadId: INTERRUPT_CHILD_NATIVE_THREAD,
              agentPath: "/root/stop_hold",
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/started/child",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/started/child-command",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_CHILD_COMMAND_ITEM,
              processId: "57682",
            },
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_CHILD_NATIVE_TURN,
            startedAtMs: 1782622441500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/root",
        frame: {
          id: 4,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/root",
        frame: { id: 4, result: {} },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/child",
        frame: {
          id: 5,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/child",
        frame: { id: 5, result: {} },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/child",
        frame: {
          id: 6,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_CHILD_NATIVE_THREAD, processId: "57682" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/child",
        frame: { id: 6, result: { terminated: true } },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/root",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: INTERRUPT_NATIVE_TURN, status: "interrupted" }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/child-completed-race",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_CHILD_NATIVE_TURN,
              status: "completed",
            }),
          },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  const assertChildProviderTerminalBeforeRoot = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
    rootThreadId: ThreadId,
  ) => {
    const terminalIndex = events.findIndex((event) => event.type === "turn.terminal");
    const childProviderTurnIndex = events.findIndex(
      (event) =>
        event.type === "provider_turn.updated" &&
        event.threadId !== rootThreadId &&
        event.providerTurn.status === "interrupted",
    );
    const childProviderThreadIndex = events.findIndex(
      (event) =>
        event.type === "provider_thread.updated" &&
        event.providerThread.appThreadId !== rootThreadId &&
        event.providerThread.status === "idle",
    );
    assert.isAtLeast(childProviderTurnIndex, 0, "child provider turn must terminalize");
    assert.isAtLeast(childProviderThreadIndex, 0, "child provider thread must become idle");
    assert.isAbove(
      terminalIndex,
      childProviderTurnIndex,
      "child provider turn must terminalize before the root run",
    );
    assert.isAbove(
      terminalIndex,
      childProviderThreadIndex,
      "child provider thread must become idle before the root run",
    );
  };

  it.effect("contains descendant commands and keeps Stop authoritative", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptSubagentCommandTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-subagent-command"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
                event.turnItem.status === "running",
            ),
          "running child command item",
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
        });

        yield* awaitUntil(() => harness.terminalEvents().length === 1, "interrupted root terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
        const childCommandUpdates = harness.events.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "turn_item.updated" }
          > =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM,
        );
        assert.equal(childCommandUpdates.at(-1)?.turnItem.status, "interrupted");
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
        assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const childInterruptResponseIndex = interruptSubagentCommandTranscript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === "turn/interrupt/child",
  );
  const rootInterruptResponseIndex = interruptSubagentCommandTranscript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === "turn/interrupt/root",
  );
  const interruptSubagentRequestFailureTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-subagent-request-failure",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, rootInterruptResponseIndex + 1),
      {
        type: "emit_inbound",
        label: "turn/completed/root-before-child-interrupt-failure",
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: INTERRUPT_NATIVE_TURN, status: "interrupted" }),
          },
        },
      },
      ...interruptSubagentCommandTranscript.entries.slice(
        rootInterruptResponseIndex + 1,
        childInterruptResponseIndex,
      ),
      {
        type: "emit_inbound",
        label: "turn/interrupt/child",
        frame: {
          id: 5,
          error: { code: -32_000, message: "child interrupt request failed" },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect("terminalizes descendants before the root when an interrupt request fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptSubagentRequestFailureTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-subagent-request-failure"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
                event.turnItem.status === "running",
            ),
          "running child command item",
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        const interruptExit = yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
          .pipe(Effect.exit);

        assert.equal(interruptExit._tag, "Failure");
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "interrupted root terminal");
        assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const childTerminationResponseIndex = interruptSubagentCommandTranscript.entries.findIndex(
    (entry) =>
      entry.type === "emit_inbound" && entry.label === "thread/backgroundTerminals/terminate/child",
  );
  const interruptSubagentTimeoutTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-subagent-timeout",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, childTerminationResponseIndex + 1),
      {
        type: "emit_inbound",
        label: "item/started/child-timeout-boundary",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_CHILD_TIMEOUT_BOUNDARY_ITEM,
              processId: null,
            },
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_CHILD_NATIVE_TURN,
            startedAtMs: 1782622441600,
          },
        },
      },
    ],
  });

  it.effect("terminalizes timed-out descendants before the root", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptSubagentTimeoutTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-subagent-timeout"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
                event.turnItem.status === "running",
            ),
          "running child command item",
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        const interruptFiber = yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
          .pipe(Effect.forkScoped);
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_TIMEOUT_BOUNDARY_ITEM &&
                event.turnItem.status === "running",
            ),
          "child timeout boundary item",
        );
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(interruptFiber);

        yield* awaitUntil(() => harness.terminalEvents().length === 1, "interrupted root terminal");
        assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const rootCompletionIndex = interruptSubagentCommandTranscript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
  );
  const interruptLateSubagentTurnTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-late-subagent-turn",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, rootCompletionIndex),
      {
        type: "emit_inbound",
        label: "turn/started/late-child",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_LATE_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      ...interruptSubagentCommandTranscript.entries.slice(rootCompletionIndex, -1),
      {
        type: "expect_outbound",
        label: "turn/interrupt/late-child",
        frame: {
          id: 7,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_LATE_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/late-child",
        frame: { id: 7, result: {} },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect("interrupts descendants that start after the initial Stop snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptLateSubagentTurnTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-late-subagent-turn"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
                event.turnItem.status === "running",
            ),
          "running child command item",
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        const interruptFiber = yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
          .pipe(Effect.forkScoped);
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
            ),
          "late child provider turn",
        );
        yield* Fiber.join(interruptFiber);

        yield* awaitUntil(() => harness.terminalEvents().length === 1, "interrupted root terminal");
        const lateChildUpdates = harness.events.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
        );
        assert.equal(lateChildUpdates.at(-1)?.providerTurn.status, "interrupted");
        assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const interruptRescanLateSubagentTurnTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-rescan-late-subagent-turn",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, childTerminationResponseIndex + 1),
      {
        type: "emit_inbound",
        label: "turn/started/late-child-1",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_LATE_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/late-child-1",
        frame: {
          id: 7,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_LATE_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/started/late-child-2",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_LATE_CHILD_2_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/late-child-1",
        frame: { id: 7, result: {} },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/late-child-2",
        frame: {
          id: 8,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_LATE_CHILD_2_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/late-child-2",
        frame: { id: 8, result: {} },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect("interrupts descendants discovered only by the final interrupt rescan", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptRescanLateSubagentTurnTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-rescan-late-subagent-turn"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
                event.turnItem.status === "running",
            ),
          "running child command item",
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        const interruptFiber = yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
          .pipe(Effect.forkScoped);
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
            ),
          "late child 1 provider turn",
        );
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(interruptFiber);

        yield* awaitUntil(() => harness.terminalEvents().length === 1, "interrupted root terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");

        const rootTerminalIndex = harness.events.findIndex(
          (event) => event.type === "turn.terminal",
        );
        const lateChild1InterruptedIndex = harness.events.findIndex(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN &&
            event.providerTurn.status === "interrupted",
        );
        const lateChild2InterruptedIndex = harness.events.findIndex(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_2_NATIVE_TURN &&
            event.providerTurn.status === "interrupted",
        );
        assert.isAtLeast(
          lateChild1InterruptedIndex,
          0,
          "late child 1 must terminalize interrupted",
        );
        assert.isAtLeast(
          lateChild2InterruptedIndex,
          0,
          "late child 2 must terminalize interrupted",
        );
        assert.isAbove(
          rootTerminalIndex,
          lateChild1InterruptedIndex,
          "late child 1 must terminalize before the root run",
        );
        assert.isAbove(
          rootTerminalIndex,
          lateChild2InterruptedIndex,
          "late child 2 must terminalize before the root run",
        );
        assertChildProviderTerminalBeforeRoot(harness.events, harness.threadId);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const interruptTimeoutTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-timeout",
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: INTERRUPT_NATIVE_THREAD,
        nativeTurnId: INTERRUPT_NATIVE_TURN,
        prompt: INTERRUPT_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: interruptCommandItem("inProgress"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt",
        frame: {
          id: 4,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt",
        frame: { id: 4, result: {} },
      },
      {
        type: "emit_inbound",
        label: "item/started/command-two-after-interrupt-response",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_COMMAND_ITEM_TWO,
              command: INTERRUPT_COMMAND_TWO,
              processId: "57681",
              commandActions: [{ type: "unknown", command: INTERRUPT_COMMAND_TWO }],
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622440600,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/one",
        frame: {
          id: 5,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57680" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/one",
        frame: { id: 5, result: { terminated: true } },
      },
      {
        type: "emit_inbound",
        label: "item/started/command-at-timeout-boundary",
        afterMs: 9_999,
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_TIMEOUT_BOUNDARY_ITEM,
              command: "echo TIMEOUT_BOUNDARY",
              processId: null,
              commandActions: [{ type: "unknown", command: "echo TIMEOUT_BOUNDARY" }],
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622450500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/two",
        frame: {
          id: 6,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57681" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/two",
        frame: { id: 6, result: { terminated: true } },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/late",
        afterMs: 20_000,
        frame: {
          method: "turn/completed",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_NATIVE_TURN,
              status: "interrupted",
            }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/started/command-after-timeout",
        frame: {
          method: "item/started",
          params: {
            item: {
              ...interruptCommandItem("inProgress"),
              id: INTERRUPT_TIMEOUT_LATE_ITEM,
              command: "echo LATE_AFTER_TIMEOUT",
              processId: null,
              commandActions: [{ type: "unknown", command: "echo LATE_AFTER_TIMEOUT" }],
            },
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            startedAtMs: 1782622470500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-late",
        frame: {
          method: "item/completed",
          params: {
            item: interruptCommandItem("completed"),
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: INTERRUPT_NATIVE_TURN,
            completedAtMs: 1782622465500,
          },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect("bounds interrupt settlement and drops late completion events", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptTimeoutTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-timeout"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.filter(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.status === "running",
            ).length === 1,
          "running command item",
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated",
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        const interruptFiber = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId,
          })
          .pipe(Effect.forkScoped);
        yield* awaitUntil(
          () =>
            harness.events.filter(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.status === "running",
            ).length === 2,
          "post-interrupt running command item",
        );

        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(interruptFiber);
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "timeout terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
        const terminalProviderTurnsBeforeLateEvents = harness.events.filter(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "interrupted",
        );
        assert.lengthOf(terminalProviderTurnsBeforeLateEvents, 1);

        const commandUpdatesBeforeLateEvents = harness.events.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "turn_item.updated" }
          > => event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
        );
        const terminalCommands = commandUpdatesBeforeLateEvents.filter(
          (event) =>
            event.turnItem.status === "interrupted" &&
            event.turnItem.nativeItemRef?.nativeId !== INTERRUPT_TIMEOUT_BOUNDARY_ITEM,
        );
        assert.lengthOf(terminalCommands, 2);
        const boundaryUpdates = commandUpdatesBeforeLateEvents.filter(
          (event) => event.turnItem.nativeItemRef?.nativeId === INTERRUPT_TIMEOUT_BOUNDARY_ITEM,
        );
        const lastBoundaryUpdate = boundaryUpdates.at(-1);
        assert.isDefined(lastBoundaryUpdate);
        assert.equal(lastBoundaryUpdate.turnItem.status, "interrupted");
        assert.isFalse(yield* harness.hasPendingBackgroundWork);

        yield* TestClock.adjust("20 seconds");
        for (let attempt = 0; attempt < 100; attempt++) {
          yield* Effect.yieldNow;
        }
        assert.lengthOf(harness.terminalEvents(), 1);
        assert.lengthOf(
          harness.events.filter(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "interrupted",
          ),
          terminalProviderTurnsBeforeLateEvents.length,
          "late completion must not duplicate provider-turn finalization",
        );
        assert.lengthOf(
          harness.events.filter(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
          ),
          commandUpdatesBeforeLateEvents.length,
          "late starts and completions must not project after timeout",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const interruptTerminationFailureTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-termination-failure",
    entries: [
      ...interruptMidCommandTranscript.entries
        .filter(
          (entry) => entry.type === "runtime_exit" || entry.label !== "item/completed/command-late",
        )
        .map((entry) =>
          entry.type === "emit_inbound" &&
          entry.label === "thread/backgroundTerminals/list/after-false"
            ? {
                ...entry,
                frame: {
                  id: 6,
                  result: {
                    data: [{ processId: "57680" }],
                    nextCursor: null,
                  },
                },
              }
            : entry,
        ),
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/terminate/one-retry",
        frame: {
          id: 8,
          method: "thread/backgroundTerminals/terminate",
          params: { threadId: INTERRUPT_NATIVE_THREAD, processId: "57680" },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/terminate/one-retry",
        frame: { id: 8, result: { terminated: false } },
      },
      {
        type: "expect_outbound",
        label: "thread/backgroundTerminals/list/after-false-retry",
        frame: {
          id: 9,
          method: "thread/backgroundTerminals/list",
          params: { threadId: INTERRUPT_NATIVE_THREAD },
        },
      },
      {
        type: "emit_inbound",
        label: "thread/backgroundTerminals/list/after-false-retry",
        frame: {
          id: 9,
          result: { data: [{ processId: "57680" }], nextCursor: null },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect("attempts every terminal and cleans up tracking when termination fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(interruptTerminationFailureTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-interrupt-termination-failure"),
            text: INTERRUPT_PROMPT,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.status === "running",
            ),
          "running command item",
        );
        const providerTurnId = harness.events.find(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated",
        )?.providerTurn.id;
        assert.isDefined(providerTurnId);

        const interruptExit = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId,
          })
          .pipe(Effect.exit);

        assert.equal(interruptExit._tag, "Failure");
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "interrupted terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const interruptSubagentTurnAfterStopTranscript = makeCodexReplayTranscript({
    scenario: "codex-interrupt-subagent-turn-after-stop",
    entries: [
      ...interruptSubagentCommandTranscript.entries.slice(0, -1),
      {
        type: "emit_inbound",
        label: "turn/started/child-after-stop",
        frame: {
          method: "turn/started",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: INTERRUPT_LATE_CHILD_NATIVE_TURN,
              status: "inProgress",
            }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "turn/interrupt/child-after-stop",
        frame: {
          id: 7,
          method: "turn/interrupt",
          params: {
            threadId: INTERRUPT_CHILD_NATIVE_THREAD,
            turnId: INTERRUPT_LATE_CHILD_NATIVE_TURN,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/interrupt/child-after-stop",
        frame: { id: 7, result: {} },
      },
      {
        type: "emit_inbound",
        label: "thread/goal/updated/root",
        frame: {
          method: "thread/goal/updated",
          params: {
            threadId: INTERRUPT_NATIVE_THREAD,
            turnId: null,
            goal: {
              threadId: INTERRUPT_NATIVE_THREAD,
              objective: INTERRUPT_PROMPT,
              status: "paused",
              tokenBudget: null,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: 1782622440,
              updatedAt: 1782622450,
            },
          },
        },
      },
      { type: "runtime_exit", status: "success" },
    ],
  });

  it.effect(
    "keeps reading notifications while interrupting a child turn that starts after Stop",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeCodexReplayHarness(interruptSubagentTurnAfterStopTranscript);
          const now = yield* DateTime.now;

          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-codex-interrupt-subagent-turn-after-stop"),
              text: INTERRUPT_PROMPT,
            }),
          );
          yield* awaitUntil(
            () =>
              harness.events.some(
                (event) =>
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "command_execution" &&
                  event.turnItem.nativeItemRef?.nativeId === INTERRUPT_CHILD_COMMAND_ITEM &&
                  event.turnItem.status === "running",
              ),
            "running child command item",
          );
          const providerTurnId = harness.events.find(
            (
              event,
            ): event is Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "provider_turn.updated" }
            > => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
          )?.providerTurn.id;
          assert.isDefined(providerTurnId);

          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId,
          });
          yield* awaitUntil(
            () => harness.terminalEvents().length === 1,
            "interrupted root terminal",
          );

          // The TestClock never reaches the interrupt's timeout, so this arrives only
          // if the reader is free to read the interrupt response and the frame after it.
          yield* awaitUntil(
            () =>
              harness.events.some(
                (event) =>
                  event.type === "provider_thread.updated" &&
                  event.providerThread.goal?.status === "paused",
              ),
            "paused goal after the interrupt response",
          );
          assert.isFalse(
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === INTERRUPT_LATE_CHILD_NATIVE_TURN,
            ),
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each([false, true])(
    "preserves a final answer that repeats a preceding partial answer (streamed: %s)",
    (streamed) =>
      Effect.scoped(
        Effect.gen(function* () {
          const transcript = finalAnswerTranscript("codex-partial-then-final", [
            { id: "partial", text: "CODEX_RECOVERY_OK", phase: "partial_answer", streamed },
            { id: "final", text: "CODEX_RECOVERY_OK", phase: "final_answer", streamed },
          ]);
          const harness = yield* makeCodexReplayHarness(transcript);
          const now = yield* DateTime.now;
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-codex-partial-then-final"),
              text: "Reply with the requested recovery marker.",
            }),
          );
          yield* harness.awaitTerminal(1);
          assert.deepEqual(
            assistantMessages(harness.events).map((event) => event.message.text),
            ["CODEX_RECOVERY_OK", "CODEX_RECOVERY_OK"],
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  // Frames recorded from Codex 0.180, whose terminal prints each as its own line.
  const hookRun = (status: string, entries: ReadonlyArray<unknown>, eventName: string) => ({
    id: "user-prompt-submit:0:/tmp/codex-home/hooks.json",
    eventName,
    handlerType: "command",
    executionMode: "sync",
    scope: "turn",
    sourcePath: "/tmp/codex-home/hooks.json",
    source: "user",
    displayOrder: 0,
    status,
    statusMessage: null,
    startedAt: 1798011801,
    completedAt: 1798011801,
    durationMs: 12,
    entries,
  });
  const configProblem =
    "Error parsing rules; custom rules not applied.\n  /tmp/codex-home/rules/default.rules";
  const skippedSettings = [
    "Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n  user (/tmp/codex-home/config.toml): `features.old_flag` is ignored.",
    "Codex is ignoring 2 unrecognized configuration settings. Check for typos or deprecated settings.\n  project (/tmp/.codex/config.toml): `features.old_flag` is ignored.\n  user (/tmp/codex-home/config.toml): `features.old_flag` is ignored.",
    "Ignored unsupported project-local config keys in /tmp/.codex/config.toml: notify. If you want these settings to apply, manually set them in your user-level config.toml.",
  ];
  it.effect.each([
    {
      name: "a warning sent while the thread loads, once",
      before: [
        { method: "warning", params: { message: "Your account was flagged." } },
        { method: "warning", params: { message: "Your account was flagged." } },
      ],
      during: [{ method: "warning", params: { message: "Your account was flagged." } }],
      expected: ["Your account was flagged."],
    },
    {
      name: "a settings problem Codex reports for the process and the thread",
      before: [
        { method: "configWarning", params: { summary: configProblem, details: null } },
        { method: "warning", params: { message: configProblem } },
      ],
      during: [],
      expected: [configProblem],
    },
    {
      name: "an MCP server that did not start",
      before: [
        {
          method: "mcpServer/startupStatus/updated",
          params: { name: "broken", status: "starting", error: null, failureReason: null },
        },
        {
          method: "mcpServer/startupStatus/updated",
          params: {
            name: "broken",
            status: "failed",
            error:
              "MCP client for `broken` failed to start: MCP startup failed: No such file or directory (os error 2)",
            failureReason: null,
          },
        },
      ],
      during: [
        {
          method: "mcpServer/startupStatus/updated",
          params: {
            name: "linear",
            status: "failed",
            error: "expired",
            failureReason: "reauthenticationRequired",
          },
        },
      ],
      expected: [
        "The MCP server “broken” did not start: its command is not installed on this computer.",
        "The MCP server “linear” needs you to sign in. Run codex mcp login linear in a terminal.",
      ],
    },
    {
      name: "a prompt the user's own hook blocked",
      before: [],
      during: [
        {
          method: "hook/completed",
          params: {
            run: hookRun(
              "blocked",
              [{ kind: "feedback", text: "blocked here" }],
              "userPromptSubmit",
            ),
          },
        },
      ],
      expected: ["Your hook blocked this message: blocked here"],
    },
    {
      name: "a turn the user's own hook stopped",
      before: [],
      during: [
        {
          method: "hook/completed",
          params: {
            run: hookRun("stopped", [{ kind: "stop", text: "office hours" }], "postToolUse"),
          },
        },
        {
          // Codex 0.179 added this hook event.
          method: "hook/completed",
          params: {
            run: hookRun("stopped", [{ kind: "stop", text: "over budget" }], "preModelRequest"),
          },
        },
      ],
      expected: [
        "Your hook stopped Codex here: office hours",
        "Your hook stopped Codex here: over budget",
      ],
    },
    {
      name: "why the user's own hook kept Codex working",
      before: [],
      during: [
        {
          method: "hook/completed",
          params: {
            run: hookRun("blocked", [{ kind: "feedback", text: "Tests are not run yet" }], "stop"),
          },
        },
      ],
      expected: ["Your Stop hook kept Codex working: Tests are not run yet"],
    },
    {
      name: "a hook that breaks on every tool call, once",
      before: [],
      during: ["preToolUse", "preToolUse", "postToolUse"].map((eventName) => ({
        method: "hook/completed",
        params: {
          run: hookRun("failed", [{ kind: "error", text: "hook exited with code 127" }], eventName),
        },
      })),
      expected: [
        "Your PreToolUse hook failed: exited with code 127",
        "Your PostToolUse hook failed: exited with code 127",
      ],
    },
    {
      name: "another model answering for safety reasons",
      before: [],
      during: [
        {
          method: "model/rerouted",
          params: {
            fromModel: "gpt-5.6",
            toModel: "gpt-5.2",
            reason: "highRiskCyberActivity",
          },
        },
      ],
      expected: [
        "OpenAI flagged this request as possible high-risk cyber activity, so gpt-5.2 answered instead of gpt-5.6.",
      ],
    },
    {
      // Codex 0.180.0 sends its reviewer's verdict on every request.
      name: "why the approval reviewer stopped a step, and nothing for one it approved",
      before: [],
      during: [
        "approved (risk: low, authorization: high): The user asked for this file.",
        "denied (risk: high, authorization: low): It deletes files outside the project.",
        "failed: guardian assessment was not valid JSON",
      ].map((verdict) => ({
        method: "guardianWarning",
        params: { message: `Automatic approval review ${verdict}` },
      })),
      expected: [
        "Codex’s reviewer did not allow this step: It deletes files outside the project.",
        "Codex’s reviewer could not check this step, so it did not run: guardian assessment was not valid JSON",
      ],
    },
    {
      name: "why OpenAI's extra safety checks slow a reply down",
      before: [],
      during: [
        { method: "autoApprovalReview/strictReviewRequired", params: { startedAtMs: 1 } },
        ...[true, true, false].map((showBufferingUi) => ({
          method: "model/safetyBuffering/updated",
          params: { model: "gpt-6.3-astra", reasons: [], useCases: [], showBufferingUi },
        })),
        { method: "model/verification", params: { verifications: ["trustedAccessForCyber"] } },
        { method: "model/verification", params: { verifications: ["trustedAccessForCyber"] } },
      ],
      expected: [
        "OpenAI asked for extra safety checks on this request, so some steps may take longer.",
        "OpenAI holds this answer back while it runs extra safety checks, so it may take longer to appear.",
        "OpenAI flagged this account’s chats as possible cybersecurity risk, so replies may take longer while it runs extra safety checks. For security work, apply at https://chatgpt.com/cyber.",
      ],
    },
    {
      name: "nothing for lines a chat's user cannot act on",
      before: [
        ...skippedSettings.flatMap((message) => [
          { method: "configWarning", params: { summary: message, details: null } },
          { method: "warning", params: { message } },
        ]),
        {
          method: "warning",
          params: {
            message:
              "Model metadata for `gpt-5.6` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.",
          },
        },
      ],
      during: [
        {
          method: "hook/completed",
          params: { run: hookRun("completed", [], "stop") },
        },
      ],
      expected: [],
    },
  ])("shows $name", ({ before, during, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "native-notices";
        const nativeTurnId = "turn-notices";
        const preamble = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." });
        const turnStart = preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        );
        assert.isAbove(turnStart, 0);
        const emit = (
          frames: ReadonlyArray<{ readonly method: string; readonly params: object }>,
        ) =>
          frames.map(({ method, params }) => ({
            type: "emit_inbound" as const,
            frame: {
              method,
              params:
                method === "configWarning"
                  ? params
                  : { threadId: nativeThreadId, turnId: nativeTurnId, ...params },
            },
          }));
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-notices",
            entries: [
              ...preamble.slice(0, turnStart),
              ...emit(before),
              ...preamble.slice(turnStart),
              ...emit(during),
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            text: "Continue.",
            attemptId: RunAttemptId.make("attempt-notices"),
          }),
        );
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
              ? [event.turnItem.message]
              : [],
          ),
          expected,
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const childStartedEntries = (input: {
    readonly rootThreadId: string;
    readonly rootTurnId: string;
    readonly childThreadId: string;
    readonly childTurnId: string;
  }): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
    {
      type: "emit_inbound",
      frame: {
        method: "item/completed",
        params: {
          item: {
            type: "subAgentActivity",
            id: `spawn-${input.childThreadId}`,
            kind: "started",
            agentThreadId: input.childThreadId,
            agentPath: `/root/${input.childThreadId}`,
          },
          threadId: input.rootThreadId,
          turnId: input.rootTurnId,
          completedAtMs: 1782622441000,
        },
      },
    },
    {
      type: "emit_inbound",
      frame: {
        method: "turn/started",
        params: {
          threadId: input.childThreadId,
          turn: makeCodexReplayTurn({ id: input.childTurnId, status: "inProgress" }),
        },
      },
    },
  ];

  // Real Codex 0.180: a turn that ended while Stop was on its way refuses turn/interrupt.
  it.effect.each([
    { name: "has just ended", code: -32_600, message: "no active turn to interrupt" },
    { name: "will not stop", code: -32_603, message: "internal error" },
  ])("Stop still reaches the subagents when their lead's turn $name", ({ code, message, name }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = { rootThreadId: "ended-root", rootTurnId: "ended-root-turn" };
        const child = { childThreadId: "ended-child", childTurnId: "ended-child-turn" };
        const prompt = "Delegate it.";
        const ended = (threadId: string, id: string, status: "completed" | "interrupted") => ({
          type: "emit_inbound" as const,
          frame: {
            method: "turn/completed",
            params: { threadId, turn: makeCodexReplayTurn({ id, status }) },
          },
        });
        const interrupt = (id: number, threadId: string, turnId: string) => ({
          type: "expect_outbound" as const,
          frame: { id, method: "turn/interrupt", params: { threadId, turnId } },
        });
        const stopped: Array<unknown> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "stop-ended-root",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: root.rootThreadId,
                nativeTurnId: root.rootTurnId,
                prompt,
              }),
              ...childStartedEntries({ ...root, ...child }),
              interrupt(4, root.rootThreadId, root.rootTurnId),
              ended(root.rootThreadId, root.rootTurnId, "completed"),
              { type: "emit_inbound", frame: { id: 4, error: { code, message } } },
              interrupt(5, child.childThreadId, child.childTurnId),
              ended(child.childThreadId, child.childTurnId, "interrupted"),
              { type: "emit_inbound", frame: { id: 5, result: {} } },
            ],
          }),
          undefined,
          (method, params) =>
            Effect.sync(() => {
              if (method === "turn/interrupt")
                stopped.push(Reflect.get(Object(params), "threadId"));
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("stop-ended-root-attempt"),
            text: prompt,
          }),
        );
        yield* awaitUntil(
          () => harness.subagentUpdates().some(({ subagent }) => subagent.status === "running"),
          "running subagent",
        );
        const turn = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" && event.threadId === harness.threadId
            ? [event.providerTurn]
            : [],
        )[0];
        assert.isDefined(turn);
        const exit = yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId: turn.id })
          .pipe(Effect.exit);
        assert.deepEqual(stopped, [root.rootThreadId, child.childThreadId]);
        assert.equal(exit._tag, name === "has just ended" ? "Success" : "Failure");
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("asks a subagent's question on its lead's thread, where the user can see it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = { rootThreadId: "child-form-root", rootTurnId: "child-form-root-turn" };
        const child = { childThreadId: "child-form-child", childTurnId: "child-form-child-turn" };
        const prompt = "Let a subagent deploy it.";
        const pending =
          yield* Deferred.make<Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>>();
        const completed = (threadId: string, id: string) => ({
          type: "emit_inbound" as const,
          frame: {
            method: "turn/completed",
            params: { threadId, turn: makeCodexReplayTurn({ id, status: "completed" }) },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "child-form",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: root.rootThreadId,
                nativeTurnId: root.rootTurnId,
                prompt,
              }),
              ...childStartedEntries({ ...root, ...child }),
              {
                type: "emit_inbound",
                frame: {
                  id: 0,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: child.childThreadId,
                    turnId: child.childTurnId,
                    serverName: "deploy",
                    mode: "form",
                    message: "How many replicas?",
                    requestedSchema: {
                      type: "object",
                      properties: { count: { type: "integer", title: "Replicas" } },
                      required: ["count"],
                    },
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { id: 0, result: { action: "accept", content: { count: 3 } } },
              },
              completed(child.childThreadId, child.childTurnId),
              completed(root.rootThreadId, root.rootTurnId),
            ],
          }),
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
              ? Deferred.succeed(pending, event.turnItem)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("child-form-attempt"),
            text: prompt,
          }),
        );
        const question = yield* Effect.raceFirst(
          Deferred.await(pending),
          harness.firstTerminal.pipe(Effect.andThen(Effect.die("The user was not asked"))),
        );
        assert.equal(question.threadId, harness.threadId);
        assert.equal(question.runId, RunId.make("run-child-form-attempt"));
        const node = harness.events.flatMap((event) =>
          event.type === "node.updated" && event.node.id === question.nodeId ? [event.node] : [],
        )[0];
        assert.equal(node?.parentNodeId, harness.subagentUpdates()[0]?.subagent.id);
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: question.requestId,
          answers: { count: "3" },
        });
        yield* harness.firstTerminal;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("shows a chat's warnings in that chat, also when another one starts first", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const [first, second] = ["notice-first", "notice-second"].map((nativeThreadId) => ({
          nativeThreadId,
          nativeTurnId: `${nativeThreadId}-turn`,
          prompt: `Work in ${nativeThreadId}.`,
        })) as [
          Parameters<typeof codexReplayPreamble>[0],
          Parameters<typeof codexReplayPreamble>[0],
        ];
        const warning = (threadId: string, message: string) => ({
          type: "emit_inbound" as const,
          frame: { method: "warning", params: { threadId, message } },
        });
        const completed = ({ nativeThreadId, nativeTurnId }: typeof first) => ({
          type: "emit_inbound" as const,
          frame: {
            method: "turn/completed",
            params: {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
            },
          },
        });
        const requests = (input: typeof first, from: number, to: number, id: number) =>
          codexReplayPreamble(input)
            .slice(from, to)
            .map((entry) =>
              entry.type !== "runtime_exit" && Object.hasOwn(Object(entry.frame), "id")
                ? withReplayRequestId(entry, id)
                : entry,
            );
        // Both chats of the account load on one app-server; then the first one works.
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-notices-two-chats",
            entries: [
              ...codexReplayPreamble(first).slice(0, 5),
              ...requests(second, 3, 5, 3),
              warning(second.nativeThreadId, "Skill of the second project is broken."),
              warning(first.nativeThreadId, "Both projects have this problem."),
              warning(second.nativeThreadId, "Both projects have this problem."),
              ...requests(first, 5, 8, 4),
              completed(first),
              ...requests(second, 5, 8, 5),
              completed(second),
            ],
          }),
        );
        const secondThreadId = ThreadId.make("thread-notice-second");
        const secondThread = yield* harness.runtime.ensureThread({
          threadId: secondThreadId,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        const run = Effect.fnUntraced(function* (
          threadId: ThreadId,
          providerThread: OrchestrationV2ProviderThread,
          text: string,
        ) {
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId,
              providerThread,
              now: yield* DateTime.now,
              text,
              attemptId: RunAttemptId.make(`attempt-${threadId}`),
            }),
          );
        });
        yield* run(harness.threadId, harness.providerThread, first.prompt);
        yield* harness.awaitTerminal(1);
        yield* run(secondThreadId, secondThread, second.prompt);
        yield* harness.awaitTerminal(2);
        const shownIn = (threadId: ThreadId) =>
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice" &&
            event.turnItem.threadId === threadId
              ? [event.turnItem.message]
              : [],
          );
        assert.deepEqual(shownIn(harness.threadId), ["Both projects have this problem."]);
        assert.deepEqual(shownIn(secondThreadId), [
          "Skill of the second project is broken.",
          "Both projects have this problem.",
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("says once how many hooks Codex leaves out until they are approved", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "native-hooks";
        const nativeTurnId = "turn-hooks";
        const asked: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-hooks",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            hooksToReview: (cwd) =>
              CodexAdapterV2.codexHooksToReview(
                {
                  request: ((_method: string, params: { readonly cwds: ReadonlyArray<string> }) => {
                    asked.push(...params.cwds);
                    return Effect.succeed({
                      data: [
                        {
                          cwd,
                          errors: [],
                          warnings: [],
                          hooks: [
                            { enabled: true, trustStatus: "untrusted" },
                            { enabled: true, trustStatus: "modified" },
                            { enabled: true, trustStatus: "trusted" },
                            { enabled: false, trustStatus: "untrusted" },
                          ],
                        },
                      ],
                    });
                  }) as never,
                },
                cwd,
              ),
          },
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            text: "Continue.",
            attemptId: RunAttemptId.make("attempt-hooks"),
          }),
        );
        yield* harness.firstTerminal;
        assert.deepEqual(asked, [CODEX_TEST_RUNTIME_POLICY.cwd]);
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
              ? [event.turnItem.message]
              : [],
          ),
          ["2 hooks need your review before Codex runs them. Type /hooks in Codex’s own terminal."],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each([
    { update: "none", replaced: false, moved: false },
    { update: "from outside, which deletes the old version", replaced: true, moved: false },
    // The old version stays, so a turn on it loses nothing. Only the next start is another one.
    { update: "by SSHCode, which keeps the old version", replaced: false, moved: true },
  ])(
    "a turn that ran during an update says so only when it lost its program: $update",
    ({ replaced, moved }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const nativeThreadId = "native-replaced";
          const nativeTurnId = "turn-replaced";
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({
              scenario: "codex-replaced",
              entries: [
                ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
                {
                  type: "emit_inbound",
                  frame: {
                    method: "turn/completed",
                    params: {
                      threadId: nativeThreadId,
                      turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                    },
                  },
                },
              ],
            }),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { programReplaced: Effect.succeed(replaced), programMoved: Effect.succeed(moved) },
          );
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              text: "Continue.",
              attemptId: RunAttemptId.make("attempt-replaced"),
            }),
          );
          yield* harness.firstTerminal;
          assert.deepEqual(
            harness.events.flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
                ? [event.turnItem.message]
                : [],
            ),
            replaced ? [CodexAdapterV2.CODEX_REPLACED_NOTICE] : [],
          );
          assert.equal(
            yield* harness.runtime.programReplaced ?? Effect.succeed(null),
            replaced || moved,
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each(["published", "runtime"] as const)(
    "publishes sparse quota updates with %s weekly metadata",
    (source) =>
      Effect.scoped(
        Effect.gen(function* () {
          const nativeThreadId = `native-sparse-${source}`;
          const nativeTurnId = `turn-sparse-${source}`;
          const primary = { usedPercent: 47, windowDurationMins: 10080, resetsAt: 2000100000 };
          const snapshots = [
            ...(source === "runtime" ? [{ primary }] : []),
            { primary: { usedPercent: 48 } },
          ];
          const transcript = makeCodexReplayTranscript({
            scenario: `codex-sparse-${source}`,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
              ...snapshots.map((rateLimits) => ({
                type: "emit_inbound" as const,
                frame: { method: "account/rateLimits/updated", params: { rateLimits } },
              })),
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          });
          const updates: Array<
            Parameters<NonNullable<CodexAdapterV2.CodexAdapterV2Options["onUsageLimits"]>>[0]
          > = [];
          const harness = yield* makeCodexReplayHarness(
            transcript,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              ...(source === "published"
                ? {
                    getUsageLimits: Effect.succeed({
                      checkedAt: "2033-05-18T00:00:00Z",
                      windows: [
                        {
                          id: "primary",
                          kind: "weekly" as const,
                          label: "Weekly",
                          usedPercent: 47,
                          windowDurationMins: 10080,
                        },
                      ],
                    }),
                  }
                : {}),
              onUsageLimits: (update) =>
                Effect.sync(() => {
                  updates.push(update);
                }),
            },
          );
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              text: "Continue.",
              attemptId: RunAttemptId.make(`attempt-sparse-${source}`),
            }),
          );
          yield* harness.firstTerminal;
          assert.equal(updates.length, snapshots.length);
          assert.deepEqual(updates.at(-1)?.windows[0], {
            id: "primary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 48,
            windowDurationMins: 10080,
            ...(source === "runtime" ? { resetsAt: "2033-05-19T07:20:00.000Z" } : {}),
          });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each([
    {
      name: "usage",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    { name: "rate", code: "rateLimitExceeded", notification: false, expectedClass: "usage_limit" },
    {
      name: "ordinary",
      code: "contextWindowExceeded",
      notification: false,
      expectedClass: "validation_error",
    },
    {
      name: "policy-terminal",
      code: "cyberPolicy",
      notification: false,
      message: "The task is incomplete. Please retry.",
      expectedClass: "validation_error",
    },
    {
      name: "policy-notification",
      code: "cyberPolicy",
      notification: true,
      message: "The task is incomplete. Please retry.",
      expectedClass: "validation_error",
    },
    {
      name: "biology-policy",
      code: "bioPolicy",
      notification: true,
      message: "This content was flagged for possible biological risk.",
      expectedClass: "validation_error",
    },
    {
      name: "workspace-hook",
      code: "inferenceHookDenied",
      notification: true,
      message: "Your workspace inference hook blocked this request.",
      expectedClass: "validation_error",
      expectedMessage:
        "A rule of your ChatGPT workspace blocked this request. Ask its admin what it allows, or change the request.",
    },
    {
      name: "expired-login",
      code: "unauthorized",
      notification: false,
      message:
        "Your sign-in expired. Encrypted content in the login response could not be verified.",
      expectedClass: "authentication_error",
    },
    {
      name: "refused-history",
      code: "other",
      notification: true,
      message:
        '{"error": {"message": "The encrypted content for item rs_1 could not be verified. Reason: Encrypted content organization_id did not match the target organization.", "type": "invalid_request_error", "param": null, "code": "invalid_encrypted_content"}}',
      expectedClass: "validation_error",
      expectedCode: "invalid_encrypted_content",
      expectedMessage:
        "Codex can no longer read this chat’s saved history, as can happen after a change of account. Send your message again to go on in a fresh session that knows what was said.",
    },
    {
      name: "precaution",
      code: "misalignmentPolicyViolation",
      notification: false,
      message: "The response was stopped.",
      expectedClass: "validation_error",
      expectedMessage:
        "Codex stopped this chat as a precaution, because it could not confirm that the agent was acting safely and following your instructions. Start a new chat to continue.",
    },
    {
      name: "notification",
      code: "usageLimitExceeded",
      notification: true,
      expectedClass: "usage_limit",
    },
    {
      name: "replacement",
      code: "usageLimitExceeded",
      notification: true,
      expectedClass: "provider_error",
    },
    {
      name: "known-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "late-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    {
      name: "matching-details",
      code: "usageLimitExceeded",
      notification: true,
      expectedClass: "usage_limit",
    },
    {
      name: "deferred-reset",
      code: "usageLimitExceeded",
      notification: false,
      expectedClass: "usage_limit",
    },
    { name: "retry", code: "usageLimitExceeded", notification: true, expectedClass: "usage_limit" },
    // A proxy such as CLIProxyAPI strips the snapshot, so only the error text carries the reset.
    {
      name: "message-reset",
      code: "usageLimitExceeded",
      message:
        "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Nov 11th, 2033 3:37 PM.",
      notification: false,
      expectedClass: "usage_limit",
    },
  ] as const)("classifies Codex terminal failures from $name evidence", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = `native-limit-${scenario.name}`;
        const nativeTurnId = `turn-limit-${scenario.name}`;
        const message = "message" in scenario ? scenario.message : "Provider stopped this request.";
        const resetAt = "2033-05-19T07:20:00.000Z";
        const snapshot = {
          type: "emit_inbound" as const,
          label: "account/rateLimits/updated",
          frame: {
            method: "account/rateLimits/updated",
            params: {
              rateLimits: {
                limitId: "codex",
                primary: { usedPercent: 100, resetsAt: 2000100000, windowDurationMins: 300 },
              },
            },
          },
        };
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-limit-${scenario.name}`,
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
            ...(scenario.name === "known-reset" || scenario.name === "deferred-reset"
              ? [snapshot]
              : []),
            ...(scenario.name === "deferred-reset"
              ? [
                  {
                    type: "emit_inbound" as const,
                    label: "item/completed/subAgentActivity-started",
                    frame: {
                      method: "item/completed",
                      params: {
                        threadId: nativeThreadId,
                        turnId: nativeTurnId,
                        item: {
                          type: "subAgentActivity",
                          id: "limit-child-spawn",
                          kind: "started",
                          agentThreadId: "native-limit-child",
                          agentPath: "/root/limit_child",
                        },
                      },
                    },
                  },
                  {
                    type: "emit_inbound" as const,
                    label: "turn/started/child",
                    frame: {
                      method: "turn/started",
                      params: {
                        threadId: "native-limit-child",
                        turn: makeCodexReplayTurn({
                          id: "limit-child-turn",
                          status: "inProgress",
                        }),
                      },
                    },
                  },
                ]
              : []),
            ...(scenario.notification
              ? [
                  {
                    type: "emit_inbound" as const,
                    label: "error",
                    frame: {
                      method: "error",
                      params: {
                        threadId: nativeThreadId,
                        turnId: nativeTurnId,
                        willRetry: scenario.name === "retry",
                        error: {
                          message,
                          codexErrorInfo: scenario.code,
                          additionalDetails:
                            scenario.name === "matching-details"
                              ? "Detailed provider allowance explanation."
                              : null,
                        },
                      },
                    },
                  },
                ]
              : []),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: {
                    ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }),
                    error: {
                      message: scenario.name === "replacement" ? "A different failure." : message,
                      ...(scenario.notification && scenario.name !== "matching-details"
                        ? {}
                        : { codexErrorInfo: scenario.code }),
                    },
                  },
                },
              },
            },
            ...(scenario.name === "late-reset" ? [snapshot] : []),
            ...(scenario.name === "deferred-reset"
              ? [
                  {
                    ...snapshot,
                    frame: {
                      method: "account/rateLimits/updated",
                      params: {
                        rateLimits: {
                          limitId: "codex",
                          primary: {
                            usedPercent: 100,
                            resetsAt: 2000200000,
                            windowDurationMins: 300,
                          },
                        },
                      },
                    },
                  },
                  {
                    type: "emit_inbound" as const,
                    label: "turn/completed/child",
                    frame: {
                      method: "turn/completed",
                      params: {
                        threadId: "native-limit-child",
                        turn: makeCodexReplayTurn({
                          id: "limit-child-turn",
                          status: "completed",
                        }),
                      },
                    },
                  },
                ]
              : []),
          ],
        });
        const resetReceipt = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(transcript, (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.failure.resetAt === resetAt
            ? Deferred.succeed(resetReceipt, undefined)
            : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            text: "Continue.",
            attemptId: RunAttemptId.make(`attempt-limit-${scenario.name}`),
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0];
        assert.equal(terminal?.status, "failed");
        if (terminal?.status !== "failed") return;
        assert.equal(terminal.failure.class, scenario.expectedClass);
        assert.equal(terminal.threadDisposition, "reusable");
        if (scenario.expectedClass === "validation_error" && scenario.name !== "ordinary") {
          assert.equal(
            terminal.failure.code,
            "expectedCode" in scenario ? scenario.expectedCode : scenario.code,
          );
          assert.equal(terminal.failure.retryable, false);
          assert.equal(
            terminal.failure.message,
            "expectedMessage" in scenario
              ? scenario.expectedMessage
              : "Codex stopped this request under its safety policy.",
          );
        }
        if (scenario.name === "known-reset" || scenario.name === "deferred-reset")
          assert.equal(terminal.failure.resetAt, resetAt);
        if (scenario.name === "matching-details")
          assert.equal(terminal.failure.message, "Detailed provider allowance explanation.");
        if (scenario.name === "late-reset") {
          yield* Deferred.await(resetReceipt);
          const item = harness.events.find(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.failure.resetAt === resetAt,
          );
          assert.isDefined(item);
        }
        if (scenario.name === "retry") assert.equal(terminal.retry?.attempt, 1);
        if (scenario.name === "message-reset")
          assert.equal(
            terminal.failure.resetAt,
            DateTime.formatIso(
              DateTime.makeZonedUnsafe(
                { year: 2033, month: 11, day: 11, hour: 15, minute: 38 },
                { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
              ),
            ),
          );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  // Recorded from Codex 0.180.0, which calls such a turn interrupted and gives no error with it.
  it.effect.each([
    { name: "a warning", warning: true, codexErrorInfo: null, status: "failed" },
    { name: "an error code", warning: false, codexErrorInfo: "tooManyDenials", status: "failed" },
    { name: "neither", warning: false, codexErrorInfo: null, status: "interrupted" },
  ] as const)(
    "says that the reviewer stopped the turn when Codex tells it with $name",
    ({ name, warning, codexErrorInfo, status }) =>
      Effect.gen(function* () {
        const scenario = `reviewer-stop-${name.replaceAll(" ", "-")}`;
        const nativeThreadId = `${scenario}-thread`;
        const nativeTurnId = `${scenario}-turn`;
        const message =
          "Automatic approval review rejected too many approval requests for this turn (3 consecutive, 3 in the last 50 reviews); interrupting the turn.";
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "clean up" }),
              ...(warning
                ? [
                    {
                      type: "emit_inbound" as const,
                      label: "guardianWarning",
                      frame: {
                        method: "guardianWarning",
                        params: { threadId: nativeThreadId, message },
                      },
                    },
                  ]
                : []),
              {
                type: "emit_inbound",
                label: "turn/completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: {
                      ...makeCodexReplayTurn({ id: nativeTurnId, status: "interrupted" }),
                      ...(codexErrorInfo === null ? {} : { error: { message, codexErrorInfo } }),
                    },
                  },
                },
              },
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            text: "clean up",
            attemptId: RunAttemptId.make(`attempt-${scenario}`),
          }),
        );
        yield* harness.firstTerminal;
        const terminal = harness.terminalEvents()[0];
        assert.equal(terminal?.status, status);
        if (terminal?.status !== "failed") return;
        assert.equal(terminal.failure.class, "validation_error");
        assert.equal(terminal.failure.retryable, false);
        assert.equal(
          terminal.failure.message,
          "Codex’s reviewer refused too many steps, so Codex stopped. Tell it what it may do, or choose Supervised to decide each step yourself.",
        );
        // The warning says the same, so the chat shows it once.
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("ends the turn when its last answer has something Codex added later", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "native-newer-answer";
        const nativeTurnId = "turn-newer-answer";
        const answer = {
          type: "agentMessage",
          id: "answer-newer",
          text: "All done.",
          phase: "closing_answer",
          memoryCitation: null,
        };
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-newer-answer",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "say hi" }),
            {
              type: "emit_inbound",
              label: "item/completed",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1,
                  item: answer,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: {
                    ...makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                    items: [answer],
                    itemsView: "summary",
                  },
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            text: "say hi",
            attemptId: RunAttemptId.make("attempt-newer-answer"),
          }),
        );
        yield* harness.firstTerminal;
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
        assert.isTrue(
          harness.events.some(
            (event) => event.type === "message.updated" && event.message.text === "All done.",
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("fails the turn when Codex reports an error code the schema does not list", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "native-unlisted-error-info";
        const nativeTurnId = "turn-unlisted-error-info";
        const message =
          "The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.";
        const error = { message, codexErrorInfo: "modelNotFound", additionalDetails: null };
        const usage = {
          totalTokens: 1,
          inputTokens: 1,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        };
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-unlisted-error-info",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "say hi" }),
            {
              type: "emit_inbound",
              label: "error",
              frame: {
                method: "error",
                params: { threadId: nativeThreadId, turnId: nativeTurnId, willRetry: false, error },
              },
            },
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: { ...makeCodexReplayTurn({ id: nativeTurnId, status: "failed" }), error },
                },
              },
            },
            // Notifications dispatch in order, so seeing this usage means turn/completed was handled.
            {
              type: "emit_inbound",
              label: "usage",
              frame: {
                method: "thread/tokenUsage/updated",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            text: "say hi",
            attemptId: RunAttemptId.make("attempt-unlisted-error-info"),
          }),
        );
        yield* awaitUntil(
          () =>
            harness.terminalEvents().length > 0 ||
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" && event.providerTurn.tokenUsage != null,
            ),
          "terminal or usage",
        );
        const terminal = harness.terminalEvents()[0];
        assert.equal(terminal?.status, "failed");
        if (terminal?.status !== "failed") return;
        assert.equal(terminal.failure.message, message);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const FAILED_SCENARIO = "codex-failed-mid-command";
  const FAILED_NATIVE_THREAD = "native-codex-failed-thread";
  const FAILED_NATIVE_TURN = "native-codex-failed-turn";
  const FAILED_COMMAND_ITEM = "exec-codex-failed-command";
  const FAILED_COMMAND = "sleep 30";
  const FAILED_PROMPT = "Run a command that will be abandoned when the turn fails.";

  const failedMidCommandTranscript = makeCodexReplayTranscript({
    scenario: FAILED_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: FAILED_NATIVE_THREAD,
        nativeTurnId: FAILED_NATIVE_TURN,
        prompt: FAILED_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: {
              type: "commandExecution",
              id: FAILED_COMMAND_ITEM,
              command: FAILED_COMMAND,
              cwd: "/workspace",
              processId: "99",
              source: "unifiedExecStartup",
              status: "inProgress",
              commandActions: [{ type: "unknown", command: FAILED_COMMAND }],
              aggregatedOutput: null,
              exitCode: null,
              durationMs: null,
            },
            threadId: FAILED_NATIVE_THREAD,
            turnId: FAILED_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: FAILED_NATIVE_THREAD,
            turn: {
              ...makeCodexReplayTurn({
                id: FAILED_NATIVE_TURN,
                status: "failed",
              }),
              error: { message: "provider failed mid-command" },
            },
          },
        },
      },
    ],
  });

  it.effect("terminalizes running command items before turn.terminal on failed turns", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(failedMidCommandTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-failed-mid-command"),
            text: FAILED_PROMPT,
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "failed terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "failed");

        const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
        const failedCommandIndex = harness.events.findIndex(
          (event, index) =>
            index < terminalIndex &&
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "failed",
        );
        assert.isAtLeast(failedCommandIndex, 0);
        assert.isAbove(
          terminalIndex,
          failedCommandIndex,
          "failed-turn command terminalization must precede turn.terminal",
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.lengthOf(harness.continuationRequests, 0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("ends a command without a process with its turn when Codex never reports its end", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "native-codex-lost-command-thread";
        const nativeTurnId = "native-codex-lost-command-turn";
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-lost-command",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: FAILED_PROMPT }),
              {
                type: "emit_inbound",
                label: "item/started/command",
                frame: {
                  method: "item/started",
                  params: {
                    item: {
                      type: "commandExecution",
                      id: "exec-lost-command",
                      command: FAILED_COMMAND,
                      cwd: "/workspace",
                      processId: null,
                      source: "unifiedExecStartup",
                      status: "inProgress",
                      commandActions: [{ type: "unknown", command: FAILED_COMMAND }],
                      aggregatedOutput: null,
                      exitCode: null,
                      durationMs: null,
                    },
                    threadId: nativeThreadId,
                    turnId: nativeTurnId,
                    startedAtMs: 1782622440500,
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "turn/completed",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                  },
                },
              },
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-lost-command"),
            text: FAILED_PROMPT,
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "completed terminal");
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        const command = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
        );
        assert.equal(
          command?.type === "turn_item.updated" ? command.turnItem.status : undefined,
          "interrupted",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const MCP_APP_SCENARIO = "codex-mcp-app-capture";
  const MCP_APP_NATIVE_THREAD = "native-codex-mcp-app-thread";
  const MCP_APP_NATIVE_TURN = "native-codex-mcp-app-turn";
  const MCP_APP_ITEM = "mcp-weather-call";
  const MCP_APP_PROMPT = "Show the weather in Oslo.";
  const MCP_APP_RESOURCE = "ui://weather/dashboard";
  const MCP_APP_HTML = "<!doctype html><html><body><p>Weather</p><script>1</script></body></html>";
  const mcpAppToolItem = (status: "inProgress" | "completed") => ({
    type: "mcpToolCall",
    id: MCP_APP_ITEM,
    server: "weather",
    tool: "get_weather",
    status,
    arguments: { city: "Oslo" },
    mcpAppResourceUri: MCP_APP_RESOURCE,
    ...(status === "completed"
      ? { result: { content: [{ type: "text", text: "Sunny" }], structuredContent: { temp: 21 } } }
      : {}),
  });

  it.effect("shows the latest MCP task progress only on its running call", () =>
    Effect.gen(function* () {
      const threadId = MCP_APP_NATIVE_THREAD;
      const turnId = MCP_APP_NATIVE_TURN;
      const notify = (method: string, params: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label: method,
        frame: { method, params: { threadId, turnId, ...params } },
      });
      const start = (id: string) =>
        notify("item/started", {
          item: { ...mcpAppToolItem("inProgress"), id, mcpAppResourceUri: null },
          startedAtMs: 1782622440500,
        });
      const progress = (itemId: string, message: string, thread = threadId) =>
        notify("item/mcpToolCall/progress", { itemId, message, threadId: thread });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-mcp-task-progress",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: threadId,
              nativeTurnId: turnId,
              prompt: MCP_APP_PROMPT,
            }),
            start("first"),
            start("second"),
            start("third"),
            start("fourth"),
            progress("first", "Loading"),
            progress("second", "Waiting"),
            progress("third", "Reading"),
            progress("fourth", "Retrying"),
            progress("first", "Wrong chat", "other"),
            progress("first", "Working"),
            progress("first", "Working"),
            notify("item/completed", {
              item: { ...mcpAppToolItem("completed"), id: "first", mcpAppResourceUri: null },
              completedAtMs: 1782622441000,
            }),
            progress("first", "Too late"),
            notify("turn/completed", {
              turn: {
                ...makeCodexReplayTurn({ id: turnId, status: "interrupted" }),
                itemsView: "full",
                items: [
                  { ...mcpAppToolItem("completed"), id: "first", mcpAppResourceUri: null },
                  { ...mcpAppToolItem("completed"), id: "third", mcpAppResourceUri: null },
                  {
                    ...mcpAppToolItem("inProgress"),
                    id: "fourth",
                    mcpAppResourceUri: null,
                    status: "failed",
                    error: { message: "Offline" },
                  },
                ],
              },
            }),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-mcp-progress"),
          text: MCP_APP_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      const rows = (id: string) =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === id
            ? [event.turnItem]
            : [],
        );
      for (const [id, messages, status] of [
        ["first", ["Loading", "Working"], "completed"],
        ["second", ["Waiting"], "interrupted"],
        ["third", ["Reading"], "completed"],
        ["fourth", ["Retrying"], "failed"],
      ] as const) {
        const updates = rows(id);
        assert.lengthOf(updates, messages.length + 2);
        assert.equal(new Set(updates.map((item) => item.id)).size, 1);
        for (const [index, message] of messages.entries()) {
          assert.include(updates[index + 1]!.title, message);
          assert.equal(updates[index + 1]!.status, "running");
        }
        assert.equal(updates.at(-1)!.status, status);
        assert.equal(updates.at(-1)!.title, updates[0]!.title);
      }
      assert.deepEqual(rows("third").at(-1)?.output, rows("first").at(-1)?.output);
      assert.deepEqual(rows("fourth").at(-1)?.output, { error: "Offline" });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  const mcpAppTranscript = makeCodexReplayTranscript({
    scenario: MCP_APP_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: MCP_APP_NATIVE_THREAD,
        nativeTurnId: MCP_APP_NATIVE_TURN,
        prompt: MCP_APP_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/app-tool",
        frame: {
          method: "item/started",
          params: {
            item: mcpAppToolItem("inProgress"),
            threadId: MCP_APP_NATIVE_THREAD,
            turnId: MCP_APP_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/app-tool",
        frame: {
          method: "item/completed",
          params: {
            item: mcpAppToolItem("completed"),
            threadId: MCP_APP_NATIVE_THREAD,
            turnId: MCP_APP_NATIVE_TURN,
            completedAtMs: 1782622441500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: MCP_APP_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: MCP_APP_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      {
        type: "expect_outbound",
        label: "mcpServer/resource/read",
        frame: {
          id: 4,
          method: "mcpServer/resource/read",
          params: { threadId: MCP_APP_NATIVE_THREAD, server: "weather", uri: MCP_APP_RESOURCE },
        },
      },
      {
        type: "emit_inbound",
        label: "mcpServer/resource/read",
        frame: {
          id: 4,
          result: {
            contents: [
              {
                uri: MCP_APP_RESOURCE,
                mimeType: "text/html;profile=mcp-app",
                text: MCP_APP_HTML,
                _meta: { ui: { csp: { connectDomains: ["https://api.weather.test"] } } },
              },
            ],
          },
        },
      },
    ],
  });

  it.effect("captures an MCP app's resource and holds the turn open until it lands", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const appCaptured = yield* Deferred.make<OrchestrationV2TurnItem>();
        const harness = yield* makeCodexReplayHarness(mcpAppTranscript, (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.status === "completed"
            ? Deferred.succeed(appCaptured, event.turnItem)
            : Effect.void,
        );
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-mcp-app"),
            text: MCP_APP_PROMPT,
          }),
        );
        const item = yield* Deferred.await(appCaptured);
        assert.equal(harness.terminalEvents()[0]?.status, "completed");

        // The completed tool row is emitted once, with the app, never as a bare row first.
        const completedRows = harness.events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.status === "completed",
        );
        assert.lengthOf(completedRows, 1);

        assert.equal(item.type, "dynamic_tool");
        const output = item.type === "dynamic_tool" ? (item.output as Record<string, unknown>) : {};
        const reference = readMcpAppReference(output[MCP_APP_OUTPUT_KEY]);
        assert.deepEqual(
          { ...reference, attachmentId: undefined },
          {
            attachmentId: undefined,
            server: "weather",
            tool: "get_weather",
            resourceUri: MCP_APP_RESOURCE,
            csp: { connectDomains: ["https://api.weather.test"] },
          },
        );
        assert.deepEqual(output.result, {
          content: [{ type: "text", text: "Sunny" }],
          structuredContent: { temp: 21 },
        });

        const fileSystem = yield* FileSystem.FileSystem;
        const stored = yield* fileSystem.readFileString(
          resolveAttachmentPathById({
            attachmentsDir: harness.serverConfig.attachmentsDir,
            attachmentId: reference!.attachmentId,
          })!,
        );
        // Stored with the app's declared policy ahead of its scripts.
        assert.include(stored, "connect-src https://api.weather.test");
        assert.isBelow(stored.indexOf("Content-Security-Policy"), stored.indexOf("<script>"));
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  // The turn fails while the app's resource read is still outstanding (Codex
  // never answers it), so the capture must be cancelled and its tool row
  // settled before the terminal event closes ingestion.
  const failedMcpAppTranscript = makeCodexReplayTranscript({
    scenario: "codex-mcp-app-capture-failed-turn",
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: MCP_APP_NATIVE_THREAD,
        nativeTurnId: MCP_APP_NATIVE_TURN,
        prompt: MCP_APP_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/app-tool",
        frame: {
          method: "item/completed",
          params: {
            item: mcpAppToolItem("completed"),
            threadId: MCP_APP_NATIVE_THREAD,
            turnId: MCP_APP_NATIVE_TURN,
            completedAtMs: 1782622441500,
          },
        },
      },
      {
        type: "expect_outbound",
        label: "mcpServer/resource/read",
        frame: {
          id: 4,
          method: "mcpServer/resource/read",
          params: { threadId: MCP_APP_NATIVE_THREAD, server: "weather", uri: MCP_APP_RESOURCE },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: MCP_APP_NATIVE_THREAD,
            turn: {
              ...makeCodexReplayTurn({ id: MCP_APP_NATIVE_TURN, status: "failed" }),
              error: { message: "provider failed mid-capture" },
            },
          },
        },
      },
    ],
  });

  it.effect("settles a pending MCP app capture before a failed turn's terminal event", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(failedMcpAppTranscript);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-mcp-app-failed"),
            text: MCP_APP_PROMPT,
          }),
        );
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "failed terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "failed");

        const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
        const rows = harness.events.flatMap((event, index) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.status === "completed"
            ? [{ index, turnItem: event.turnItem }]
            : [],
        );
        // Settled once, as a plain tool row, ahead of the terminal event.
        assert.lengthOf(rows, 1);
        assert.isBelow(rows[0]!.index, terminalIndex);
        const output = rows[0]!.turnItem.type === "dynamic_tool" ? rows[0]!.turnItem.output : null;
        assert.isUndefined((output as Record<string, unknown> | null)?.[MCP_APP_OUTPUT_KEY]);
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  const ORPHAN_WAIT_SCENARIO = "codex-orphaned-dynamic-tool";
  const ORPHAN_WAIT_NATIVE_THREAD = "native-codex-orphan-wait-thread";
  const ORPHAN_WAIT_NATIVE_TURN = "native-codex-orphan-wait-turn";
  const ORPHAN_WAIT_ITEM = "exec-4669f3bb-78c9-4af1-b44e-daa340d2c538";
  const PERSISTENT_MONITOR_ITEM = "exec-persistent-monitor";
  const COMPLETED_WAIT_ITEM = "exec-completed-wait";
  const ORPHAN_WAIT_PROMPT = "Wait on two nested tasks, then finish.";

  const startedWait = {
    type: "emit_inbound",
    label: "item/started/completed-wait",
    frame: {
      method: "item/started",
      params: {
        item: {
          type: "mcpToolCall",
          id: COMPLETED_WAIT_ITEM,
          server: "t3-code",
          tool: "t3_thread_wait",
          status: "inProgress",
          arguments: { threadId: "thread:completed-wait", timeoutMs: 30000 },
        },
        threadId: ORPHAN_WAIT_NATIVE_THREAD,
        turnId: ORPHAN_WAIT_NATIVE_TURN,
        startedAtMs: 1782622440500,
      },
    },
  } as const;
  const orphanedDynamicToolTranscript = makeCodexReplayTranscript({
    scenario: ORPHAN_WAIT_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: ORPHAN_WAIT_NATIVE_THREAD,
        nativeTurnId: ORPHAN_WAIT_NATIVE_TURN,
        prompt: ORPHAN_WAIT_PROMPT,
      }),
      startedWait,
      {
        type: "emit_inbound",
        label: "item/completed/completed-wait",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "mcpToolCall",
              id: COMPLETED_WAIT_ITEM,
              server: "t3-code",
              tool: "t3_thread_wait",
              status: "completed",
              arguments: { threadId: "thread:completed-wait", timeoutMs: 30000 },
              result: { content: [{ type: "text", text: "idle" }] },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            completedAtMs: 1782622441500,
          },
        },
      },
      { ...startedWait, label: "item/started/replayed-wait" },
      {
        type: "emit_inbound",
        label: "item/started/orphan-wait",
        frame: {
          method: "item/started",
          params: {
            item: {
              type: "mcpToolCall",
              id: ORPHAN_WAIT_ITEM,
              server: "t3-code",
              tool: "t3_thread_wait",
              status: "inProgress",
              arguments: {
                threadId:
                  "thread:delegated-task:command%3Amcp%3Aaafffab1-e811-458a-ae83-558e542c61ff%3Adelegate-task%3Areview-mobile-reconnect-opus-20260815",
                timeoutMs: 30000,
              },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            startedAtMs: 1782622442500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/started/persistent-monitor",
        frame: {
          method: "item/started",
          params: {
            item: {
              type: "dynamicToolCall",
              id: PERSISTENT_MONITOR_ITEM,
              namespace: "grok",
              tool: "monitor",
              status: "inProgress",
              arguments: { persistent: true, command: "tail -f" },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            startedAtMs: 1782622443500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turn: makeCodexReplayTurn({
              id: ORPHAN_WAIT_NATIVE_TURN,
              status: "completed",
            }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/persistent-monitor",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "dynamicToolCall",
              id: PERSISTENT_MONITOR_ITEM,
              namespace: "grok",
              tool: "monitor",
              status: "completed",
              arguments: { persistent: true, command: "tail -f" },
              result: { content: [{ type: "text", text: "stopped" }] },
            },
            threadId: ORPHAN_WAIT_NATIVE_THREAD,
            turnId: ORPHAN_WAIT_NATIVE_TURN,
            completedAtMs: 1782622473500,
          },
        },
      },
    ],
  });

  it.effect(
    "terminalizes leftover nonpersistent dynamic tools when a completed turn never closes them",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const monitorCompleted = yield* Deferred.make<void>();
          const harness = yield* makeCodexReplayHarness(orphanedDynamicToolTranscript, (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.nativeItemRef?.nativeId === PERSISTENT_MONITOR_ITEM &&
            event.turnItem.status === "completed"
              ? Deferred.succeed(monitorCompleted, undefined)
              : Effect.void,
          );
          const now = yield* DateTime.now;

          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-codex-orphan-wait"),
              text: ORPHAN_WAIT_PROMPT,
            }),
          );
          yield* harness.firstTerminal;
          assert.equal(harness.terminalEvents()[0]?.status, "completed");

          const terminalIndex = harness.events.findIndex((event) => event.type === "turn.terminal");
          const cancelledWait = harness.events.find(
            (event, index) =>
              index < terminalIndex &&
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.nativeItemRef?.nativeId === ORPHAN_WAIT_ITEM &&
              event.turnItem.status === "cancelled",
          );
          assert.isDefined(cancelledWait);
          assert.isAbove(
            terminalIndex,
            harness.events.indexOf(cancelledWait!),
            "orphaned wait terminalization must precede turn.terminal",
          );

          const completedWaitStatuses = new Set(
            harness.events.flatMap((event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.nativeItemRef?.nativeId === COMPLETED_WAIT_ITEM
                ? [event.turnItem.status]
                : [],
            ),
          );
          assert.isTrue(
            completedWaitStatuses.has("completed"),
            "the wait that received item/completed must stay completed",
          );
          assert.isFalse(
            completedWaitStatuses.has("cancelled"),
            "a completed wait must not be rewritten as cancelled",
          );

          const persistentMonitorStatuses = new Set(
            harness.events.flatMap((event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.nativeItemRef?.nativeId === PERSISTENT_MONITOR_ITEM
                ? [event.turnItem.status]
                : [],
            ),
          );
          assert.isTrue(persistentMonitorStatuses.has("running"));
          assert.isFalse(
            persistentMonitorStatuses.has("cancelled"),
            "persistent monitors must remain running after the root turn completes",
          );
          assert.isTrue(
            yield* harness.hasPendingBackgroundWork,
            "persistent dynamic tools must keep the session residency pin until they complete",
          );

          yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(monitorCompleted);
          const lateMonitorUpdateIndex = harness.events.findIndex(
            (event, index) =>
              index > terminalIndex &&
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.nativeItemRef?.nativeId === PERSISTENT_MONITOR_ITEM &&
              event.turnItem.status === "completed",
          );
          assert.isAbove(
            lateMonitorUpdateIndex,
            terminalIndex,
            "persistent tool completion must follow turn.terminal",
          );
          assert.lengthOf(harness.terminalEvents(), 1);
          assert.isFalse(yield* harness.hasPendingBackgroundWork);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  const RESUME_SCENARIO = "codex-resume-subagent";
  const RESUME_NATIVE_THREAD = "native-codex-resume-thread";
  const RESUME_NATIVE_TURN = "native-codex-resume-root-turn";
  const RESUME_CHILD_THREAD = "native-codex-resume-child-thread";
  const RESUME_CHILD_TURN_1 = "native-codex-resume-child-turn-1";
  const RESUME_CHILD_TURN_2 = "native-codex-resume-child-turn-2";
  const RESUME_PROMPT = "Spawn a sub-agent, nudge it, and reply NUDGED.";

  const childAgentMessage = (input: {
    readonly id: string;
    readonly text: string;
    readonly turnId: string;
    readonly completedAtMs: number;
    readonly afterMs?: number;
    readonly omitPhase?: boolean;
  }): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `item/completed/${input.id}`,
    ...(input.afterMs === undefined ? {} : { afterMs: input.afterMs }),
    frame: {
      method: "item/completed",
      params: {
        item: {
          type: "agentMessage",
          id: input.id,
          text: input.text,
          ...(input.omitPhase ? {} : { phase: "final_answer" as const }),
          memoryCitation: null,
        },
        threadId: RESUME_CHILD_THREAD,
        turnId: input.turnId,
        completedAtMs: input.completedAtMs,
      },
    },
  });

  const childTurnStarted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/started/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/started",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: {
          ...makeCodexReplayTurn({ id: turnId, status: "inProgress" }),
          startedAt: turnId === RESUME_CHILD_TURN_2 ? 1782622470 : 1782622440,
        },
      },
    },
  });

  const childTurnCompleted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/completed/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/completed",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
      },
    },
  });

  const resumeSubagentTranscript = makeCodexReplayTranscript({
    scenario: RESUME_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: RESUME_NATIVE_THREAD,
        nativeTurnId: RESUME_NATIVE_TURN,
        prompt: RESUME_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/subAgentActivity-started",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "subAgentActivity",
              id: "call-codex-resume-spawn",
              kind: "started",
              agentThreadId: RESUME_CHILD_THREAD,
              agentPath: "/root/resume_agent",
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_1),
      childAgentMessage({
        id: "child-first-answer",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442000,
      }),
      childAgentMessage({
        id: "child-first-answer-empty",
        text: "",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442001,
        omitPhase: true,
      }),
      childAgentMessage({
        id: "child-first-answer-duplicate",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442002,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_1, 100),
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-resume",
              text: "NUDGED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622443000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/root",
        frame: {
          method: "turn/completed",
          params: {
            threadId: RESUME_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_2, 30_000),
      childAgentMessage({
        id: "child-resume-answer",
        text: "CODEX_RESUME_DONE",
        turnId: RESUME_CHILD_TURN_2,
        completedAtMs: 1782622480000,
        afterMs: 30_000,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_2),
    ],
  });

  it.effect("does not register the root as a child when a child messages it", () =>
    Effect.gen(function* () {
      const entries = resumeSubagentTranscript.entries;
      const childStarted = entries.findIndex(
        (entry) =>
          entry.type === "emit_inbound" && entry.label === `turn/started/${RESUME_CHILD_TURN_1}`,
      );
      const rootEnd = entries.findIndex(
        (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
      );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-child-messages-root",
          entries: [
            ...entries.slice(0, childStarted + 1),
            {
              type: "emit_inbound",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "subAgentActivity",
                    id: "call-codex-child-messages-root",
                    kind: "interacted",
                    agentThreadId: RESUME_NATIVE_THREAD,
                    agentPath: "/root",
                  },
                  threadId: RESUME_CHILD_THREAD,
                  turnId: RESUME_CHILD_TURN_1,
                  completedAtMs: 1782622441500,
                },
              },
            },
            childTurnCompleted(RESUME_CHILD_TURN_1),
            entries[rootEnd]!,
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-child-messages-root"),
          text: RESUME_PROMPT,
        }),
      );
      yield* TestClock.adjust("100 millis");
      yield* harness.awaitTerminal(1);

      assert.lengthOf(
        harness.events.filter((event) => event.type === "app_thread.created"),
        1,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  const replayResumedChild = (via: "activity" | "resumeAgent") =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-existing-child-after-restart";
        const childMessage = (
          events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          childThreadId: string | null | undefined,
          text: string,
        ) =>
          events.some(
            (event) =>
              event.type === "message.updated" &&
              event.message.threadId === childThreadId &&
              event.message.text === text,
          );
        const rootEnd = resumeSubagentTranscript.entries.findIndex(
          (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
        );
        const earlier = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: resumeSubagentTranscript.entries.slice(0, rootEnd + 1),
          }),
        );
        yield* earlier.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: earlier.threadId,
            providerThread: earlier.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-before-restart"),
            text: RESUME_PROMPT,
          }),
        );
        yield* TestClock.adjust("100 millis");
        yield* earlier.awaitTerminal(1);
        const childThreadId = earlier.subagentUpdates().at(-1)?.subagent.childThreadId;
        assert.isTrue(childMessage(earlier.events, childThreadId, "CODEX_FIRST_DONE"));

        // A fresh harness stands in for the restarted server: the parent nudges the
        // child it spawned in the earlier session, and the child runs a new turn.
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: RESUME_NATIVE_THREAD,
                nativeTurnId: RESUME_NATIVE_TURN,
                prompt: RESUME_PROMPT,
              }),
              ...(via === "activity"
                ? [
                    {
                      type: "emit_inbound" as const,
                      frame: {
                        method: "item/completed",
                        params: {
                          item: {
                            type: "subAgentActivity",
                            id: "call-codex-followup-after-restart",
                            kind: "interacted",
                            agentThreadId: RESUME_CHILD_THREAD,
                            agentPath: "/root/resume_agent",
                          },
                          threadId: RESUME_NATIVE_THREAD,
                          turnId: RESUME_NATIVE_TURN,
                          completedAtMs: 1782622460000,
                        },
                      },
                    },
                  ]
                : ["resumeAgent", "sendInput"].map((tool) => ({
                    type: "emit_inbound" as const,
                    frame: {
                      method: "item/completed",
                      params: {
                        threadId: RESUME_NATIVE_THREAD,
                        turnId: RESUME_NATIVE_TURN,
                        completedAtMs: 1782622460000,
                        item: {
                          type: "collabAgentToolCall",
                          tool,
                          id: "call-" + tool,
                          status: "completed",
                          senderThreadId: RESUME_NATIVE_THREAD,
                          receiverThreadIds: [RESUME_CHILD_THREAD],
                          prompt: tool === "sendInput" ? "More work" : null,
                          model: null,
                          reasoningEffort: null,
                          agentsStates: {
                            [RESUME_CHILD_THREAD]: { status: "completed", message: "First answer" },
                          },
                        },
                      },
                    },
                  }))),
              childTurnStarted(RESUME_CHILD_TURN_2),
              childAgentMessage({
                id: "child-answer-after-restart",
                text: "CODEX_AFTER_RESTART",
                turnId: RESUME_CHILD_TURN_2,
                completedAtMs: 1782622480000,
              }),
              childTurnCompleted(RESUME_CHILD_TURN_2),
              resumeSubagentTranscript.entries[rootEnd]!,
            ],
          }),
        );
        const childProviderThreadId = earlier.events.find(
          (event) => event.type === "provider_turn.updated" && event.threadId === childThreadId,
        );
        assert.equal(
          childProviderThreadId?.type === "provider_turn.updated"
            ? childProviderThreadId.providerTurn.ordinal
            : undefined,
          1,
        );
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-after-restart"),
            text: RESUME_PROMPT,
          }),
          // The child's turn from before the restart is stored with ordinal 1.
          readLatestProviderTurnOrdinal: (turn) =>
            Effect.succeed(
              childProviderThreadId?.type === "provider_turn.updated" &&
                turn.threadId === childThreadId &&
                turn.providerThreadId === childProviderThreadId.providerTurn.providerThreadId
                ? 1
                : 0,
            ),
        });
        yield* TestClock.adjust("100 millis");
        yield* harness.awaitTerminal(1);

        assert.isTrue(childMessage(harness.events, childThreadId, "CODEX_AFTER_RESTART"));
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.threadId === childThreadId
              ? [event.providerTurn.ordinal]
              : [],
          ),
          [2, 2],
        );
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.result, "CODEX_AFTER_RESTART");
        // The existing child thread keeps its stored title.
        assert.isTrue(
          harness.events.some(
            (event) =>
              event.type === "app_thread.created" &&
              event.appThread.id === childThreadId &&
              event.createOnly === true,
          ),
        );
        assert.isTrue(
          harness
            .subagentUpdates()
            .some(
              (event) =>
                event.subagent.childThreadId === childThreadId &&
                event.subagent.status === "running",
            ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

  it.effect("keeps tracking an existing child resumed on a fresh adapter session", () =>
    replayResumedChild("activity"),
  );
  it.effect(
    "keeps tracking a child Codex resumed after restart with only resumeAgent and sendInput",
    () => replayResumedChild("resumeAgent"),
  );

  it.effect("wakes a settled parent when its native child completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entries = resumeSubagentTranscript.entries;
        const index = (label: string) =>
          entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
        const rootCompleted = index("turn/completed/root");
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [
              ...entries.slice(0, index(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
              ...entries.slice(rootCompleted - 1, rootCompleted + 1),
              childAgentMessage({
                id: "child-late-answer",
                text: "NATIVE_CHILD_DONE",
                turnId: RESUME_CHILD_TURN_1,
                completedAtMs: 1782622480000,
                afterMs: 60_000,
              }),
              childTurnCompleted(RESUME_CHILD_TURN_1),
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-late-child"),
            text: RESUME_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        assert.lengthOf(harness.continuationRequests, 0);
        yield* TestClock.adjust("60 seconds");
        yield* awaitUntil(() => harness.continuationRequests.length === 1, "late child wake");
        assert.include(harness.continuationRequests[0]?.detail, "NATIVE_CHILD_DONE");
        assert.equal(harness.continuationRequests[0]?.delivery, "message_text");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("closes every row before an interrupted child's last turn ends the subscription", () =>
    Effect.gen(function* () {
      const entries = resumeSubagentTranscript.entries;
      const index = (label: string) =>
        entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
      const rootEnd = index("turn/completed/root");
      const stopped = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-interrupted-after-root",
          entries: [
            ...entries.slice(0, index(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
            {
              type: "emit_inbound",
              frame: {
                method: "item/started",
                params: {
                  threadId: RESUME_CHILD_THREAD,
                  turnId: RESUME_CHILD_TURN_1,
                  startedAtMs: 1782622442000,
                  item: { type: "webSearch", id: "child-search", query: "SSHCode", action: null },
                },
              },
            },
            ...entries.slice(rootEnd - 1, rootEnd + 1),
            {
              type: "emit_inbound",
              frame: {
                method: "item/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turnId: RESUME_NATIVE_TURN,
                  completedAtMs: 1782622480000,
                  item: {
                    type: "subAgentActivity",
                    id: "child-stop",
                    kind: "interrupted",
                    agentThreadId: RESUME_CHILD_THREAD,
                    agentPath: "/root/resume_agent",
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_CHILD_THREAD,
                  turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "interrupted" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "interrupted"
            ? Deferred.succeed(stopped, undefined)
            : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-interrupted-after-root"),
          text: RESUME_PROMPT,
        }),
      );
      yield* Deferred.await(stopped);
      const end = harness.events.findIndex(
        (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "interrupted",
      );
      const stored = harness.events.slice(0, end);
      assert.isTrue(stored.some((e) => e.type === "turn.terminal" && e.status === "completed"));
      assert.isTrue(
        stored.some((e) => e.type === "subagent.updated" && e.subagent.status === "interrupted"),
      );
      assert.sameMembers(
        stored.flatMap((e) =>
          e.type === "node.updated" && e.node.status === "interrupted" ? [e.node.kind] : [],
        ),
        ["root_turn", "tool_call", "subagent"],
      );
      assert.isTrue(
        stored.some(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "web_search" &&
            e.turnItem.status === "interrupted",
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("a subagent started after the turn ended has a chat the run takes in", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entries = resumeSubagentTranscript.entries;
        const index = (label: string) =>
          entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
        const rootCompleted = index("turn/completed/root");
        const nested = yield* Deferred.make<void>();
        let chats = 0;
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [
              ...entries.slice(0, index(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
              ...entries.slice(rootCompleted - 1, rootCompleted + 1),
              {
                type: "emit_inbound",
                afterMs: 60_000,
                frame: {
                  method: "item/completed",
                  params: {
                    item: {
                      type: "subAgentActivity",
                      id: "call-codex-nested-spawn",
                      kind: "started",
                      agentThreadId: "native-codex-nested-child-thread",
                      agentPath: "/root/resume_agent/deep",
                    },
                    threadId: RESUME_CHILD_THREAD,
                    turnId: RESUME_CHILD_TURN_1,
                    completedAtMs: 1782622480000,
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "app_thread.created" && ++chats === 2
              ? Deferred.succeed(nested, undefined)
              : Effect.void,
        );
        const input = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-late-nested"),
          text: RESUME_PROMPT,
        });
        yield* harness.runtime.startTurn(input);
        yield* harness.firstTerminal;
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(nested);

        const identity = {
          threadId: input.threadId,
          runId: input.runId,
          attemptId: input.attemptId,
          providerThreadId: input.providerThread.id,
        };
        let state = makeProviderEventRoutingState({ identity, providerTurnId: null });
        const created = harness.events.flatMap((event) => {
          const [accepted, next] = routeProviderEvent(event, identity, state);
          state = next;
          return event.type === "app_thread.created" ? [accepted] : [];
        });
        assert.deepEqual(created, [true, true]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each([
    { name: "current Codex Sol", model: "gpt-6-sol" },
    { name: "current Codex wrong child", model: null },
    { name: "Sol", model: "gpt-5.6-sol" },
    { name: "Fable", model: "gpt-5.6-fable" },
    { name: "Astra", model: "gpt-6-astra" },
    { name: "missing", model: null },
    { name: "invalid", model: null },
    { name: "wrong child", model: null },
  ])("reads $name child metadata without using the parent model", ({ name, model }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const metadataRead = yield* Deferred.make<void>();
        const modelReported = yield* Deferred.make<void>();
        let metadataRequests = 0;
        const harness = yield* makeCodexReplayHarness(
          resumeSubagentTranscript,
          (event) =>
            event.type === "subagent.updated" && event.subagent.model === model
              ? Deferred.succeed(modelReported, undefined)
              : Effect.void,
          undefined,
          (threadId) => {
            metadataRequests++;
            assert.equal(threadId, RESUME_CHILD_THREAD);
            return Deferred.succeed(metadataRead, undefined).pipe(
              Effect.as(
                name === "invalid"
                  ? {}
                  : {
                      thread: {
                        id: name.includes("wrong child") ? "other-child" : threadId,
                        ...(name.startsWith("current Codex")
                          ? { model: "gpt-6-sol", reasoningEffort: "high" }
                          : {}),
                      },
                      model: name.startsWith("current Codex")
                        ? null
                        : name === "wrong child"
                          ? "gpt-5.6-sol"
                          : model,
                      reasoningEffort: "high",
                      serviceTier: "priority",
                    },
              ),
            );
          },
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-child-model"),
            text: RESUME_PROMPT,
          }),
        );
        yield* Deferred.await(metadataRead);
        yield* Deferred.await(modelReported);
        yield* TestClock.adjust("100 millis");
        yield* harness.firstTerminal;
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.model, model);
        if (model) {
          assert.deepEqual(harness.subagentUpdates().at(-1)?.subagent.modelSelection?.options, [
            { id: "reasoningEffort", value: "high" },
            ...(name.startsWith("current Codex") ? [] : [{ id: "serviceTier", value: "priority" }]),
          ]);
        }
        assert.equal(metadataRequests, name === "current Codex Sol" ? 1 : 2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  // Codex 0.180 names both when it starts a child.
  it.effect(
    "shows the model and effort Codex starts a subagent with, without asking for them",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const metadataRequests: Array<string> = [];
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({
              scenario: "codex-child-started-with-model",
              entries: resumeSubagentTranscript.entries.map((entry) => {
                if (
                  entry.type !== "emit_inbound" ||
                  entry.label !== "item/completed/subAgentActivity-started"
                )
                  return entry;
                const { method, params } = entry.frame as {
                  readonly method: string;
                  readonly params: { readonly item: object };
                };
                const item = { ...params.item, model: "gpt-6-astra", reasoningEffort: "low" };
                return { ...entry, frame: { method, params: { ...params, item } } };
              }),
            }),
            undefined,
            undefined,
            (threadId, method) => {
              metadataRequests.push(method);
              return Effect.succeed({ thread: { id: threadId }, model: null });
            },
          );
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-child-started-with-model"),
              text: RESUME_PROMPT,
            }),
          );
          yield* TestClock.adjust("100 millis");
          yield* harness.firstTerminal;
          const started = harness.subagentUpdates()[0]?.subagent;
          assert.equal(started?.model, "gpt-6-astra");
          assert.deepEqual(started?.modelSelection?.options, [
            { id: "reasoningEffort", value: "low" },
          ]);
          assert.deepEqual(metadataRequests, []);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each(["failed", "malformed", "wrong child", "blank model"] as const)(
    "resumes child metadata after a %s read",
    (readResult) =>
      Effect.scoped(
        Effect.gen(function* () {
          const modelReported = yield* Deferred.make<void>();
          const model = "gpt-6-sol";
          const metadataRequests: Array<string> = [];
          const harness = yield* makeCodexReplayHarness(
            resumeSubagentTranscript,
            (event) =>
              event.type === "subagent.updated" && event.subagent.model === model
                ? Deferred.succeed(modelReported, undefined)
                : Effect.void,
            undefined,
            (threadId, method) => {
              assert.equal(threadId, RESUME_CHILD_THREAD);
              metadataRequests.push(method);
              if (method === "thread/resume") {
                return Effect.succeed({ thread: { id: threadId }, model });
              }
              switch (readResult) {
                case "failed":
                  return Effect.fail(
                    new CodexError.CodexAppServerRequestError({
                      code: -32000,
                      errorMessage: "Child metadata unavailable",
                      method,
                    }),
                  );
                case "malformed":
                  return Effect.succeed({});
                case "wrong child":
                  return Effect.succeed({ thread: { id: "other-child", model: "gpt-6-astra" } });
                case "blank model":
                  return Effect.succeed({ thread: { id: threadId, model: " \t " } });
              }
            },
          );
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-child-model-fallback"),
              text: RESUME_PROMPT,
            }),
          );
          yield* Deferred.await(modelReported);
          yield* TestClock.adjust("100 millis");
          yield* harness.firstTerminal;
          assert.equal(harness.subagentUpdates().at(-1)?.subagent.model, model);
          assert.deepEqual(metadataRequests, ["thread/read", "thread/resume"]);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each(["thread/settings/updated", "model/rerouted"] as const)(
    "keeps %s child metadata when an older lookup finishes later",
    (method) =>
      Effect.scoped(
        Effect.gen(function* () {
          const releaseMetadata = yield* Deferred.make<void>();
          const observed = yield* Deferred.make<void>();
          const model = "gpt-5.6-sol";
          const notification: CodexReplay.CodexAppServerReplayEntry = {
            type: "emit_inbound",
            frame: {
              method,
              params:
                method === "model/rerouted"
                  ? {
                      threadId: RESUME_CHILD_THREAD,
                      turnId: RESUME_CHILD_TURN_1,
                      fromModel: "gpt-6-astra",
                      toModel: model,
                      reason: "highRiskCyberActivity",
                    }
                  : {
                      threadId: RESUME_CHILD_THREAD,
                      threadSettings: {
                        model,
                        effort: "low",
                        serviceTier: "ultrafast",
                        modelProvider: "openai",
                        cwd: "/workspace",
                        approvalPolicy: "never",
                        approvalsReviewer: "auto_review",
                        collaborationMode: { mode: "default", settings: { model } },
                        sandboxPolicy: { type: "dangerFullAccess" },
                      },
                    },
            },
          };
          const initialSettings: CodexReplay.CodexAppServerReplayEntry = {
            type: "emit_inbound",
            frame: {
              method: "thread/settings/updated",
              params: {
                threadId: RESUME_CHILD_THREAD,
                threadSettings: {
                  model: "gpt-6-astra",
                  effort: "low",
                  serviceTier: "ultrafast",
                  modelProvider: "openai",
                  cwd: "/workspace",
                  approvalPolicy: "never",
                  approvalsReviewer: "auto_review",
                  collaborationMode: { mode: "default", settings: { model: "gpt-6-astra" } },
                  sandboxPolicy: { type: "dangerFullAccess" },
                },
              },
            },
          };
          const harness = yield* makeCodexReplayHarness(
            {
              ...resumeSubagentTranscript,
              entries: resumeSubagentTranscript.entries.flatMap((entry) =>
                entry.type === "emit_inbound" && entry.label === "turn/completed/root"
                  ? [entry, initialSettings, notification]
                  : [entry],
              ),
            },
            (event) =>
              event.type === "subagent.updated" && event.subagent.model === model
                ? Deferred.succeed(observed, undefined)
                : Effect.void,
            undefined,
            (threadId) =>
              Deferred.await(releaseMetadata).pipe(
                Effect.as({ thread: { id: threadId }, model: "gpt-6-astra" }),
              ),
          );
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-child-model-update"),
              text: RESUME_PROMPT,
            }),
          );
          yield* TestClock.adjust("100 millis");
          yield* Deferred.await(observed);
          assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
          yield* Deferred.succeed(releaseMetadata, undefined);
          yield* TestClock.adjust("30 seconds");
          assert.equal(harness.subagentUpdates().at(-1)?.subagent.model, model);
          assert.deepEqual(harness.subagentUpdates().at(-1)?.subagent.modelSelection?.options, [
            { id: "reasoningEffort", value: "low" },
            { id: "serviceTier", value: "ultrafast" },
          ]);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each([
    { parent: "interrupted", child: "announced", expected: "interrupted" },
    { parent: "failed", child: "announced", expected: "failed" },
    { parent: "completed", child: "closed", expected: "interrupted" },
    { parent: "completed", child: "announced", expected: "running" },
    { parent: "completed", child: "reopened", expected: "completed" },
  ] as const)(
    "tracks the $child child when the parent is $parent",
    ({ parent, child: activity, expected }) =>
      Effect.gen(function* () {
        const { entries } = resumeSubagentTranscript;
        const childStart = entries.findIndex(
          (entry) =>
            entry.type === "emit_inbound" && entry.label === `turn/started/${RESUME_CHILD_TURN_1}`,
        );
        assert.isAbove(childStart, 0);
        const closed = activity !== "announced";
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "announced-child",
            entries: [
              ...entries.slice(0, childStart),
              ...(closed
                ? [
                    {
                      type: "emit_inbound" as const,
                      frame: { method: "thread/closed", params: { threadId: RESUME_CHILD_THREAD } },
                    },
                  ]
                : []),
              ...(activity === "reopened"
                ? [childTurnStarted(RESUME_CHILD_TURN_1), childTurnCompleted(RESUME_CHILD_TURN_1)]
                : []),
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: RESUME_NATIVE_THREAD,
                    turn: makeCodexReplayTurn({
                      id: RESUME_NATIVE_TURN,
                      status: parent,
                    }),
                  },
                },
              },
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("announced-child"),
            text: RESUME_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const child = harness.subagentUpdates().at(-1)?.subagent;
        assert.isDefined(child);
        assert.equal(child.status, expected);
        assert.equal(yield* harness.hasPendingBackgroundWork, expected === "running");
        const nodes = new Map<string, string>();
        for (const event of harness.events) {
          if (
            event.type === "node.updated" &&
            (event.node.id === child.id || event.node.threadId === child.childThreadId)
          )
            nodes.set(event.node.id, event.node.status);
        }
        assert.deepEqual([...nodes.values()], [expected, expected]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("preserves a subagent result across a trailing empty final and resume", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entries = [...resumeSubagentTranscript.entries];
        const completion = entries.findIndex(
          (entry) =>
            entry.type === "emit_inbound" &&
            entry.label === `turn/completed/${RESUME_CHILD_TURN_1}`,
        );
        entries.splice(
          completion,
          0,
          childAgentMessage({
            id: "child-only-source",
            text: "\ue200cite\ue202turn0search0\ue201",
            turnId: RESUME_CHILD_TURN_1,
            completedAtMs: 1782622442003,
          }),
        );
        const harness = yield* makeCodexReplayHarness({ ...resumeSubagentTranscript, entries });
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-codex-resume"),
            text: RESUME_PROMPT,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.subagentUpdates().some((event) => event.subagent.result === "CODEX_FIRST_DONE"),
          "first subagent result",
        );
        assert.lengthOf(
          harness.subagentUpdates().filter((event) => event.subagent.result === "CODEX_FIRST_DONE"),
          1,
        );
        yield* TestClock.adjust("100 millis");
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");
        assert.equal(harness.terminalEvents()[0]?.status, "completed");
        const settledUpdates = harness.subagentUpdates();
        const firstCompletion = settledUpdates[settledUpdates.length - 1];
        assert.equal(firstCompletion?.subagent.status, "completed");
        assert.equal(firstCompletion?.subagent.result, "CODEX_FIRST_DONE");
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        const settledUpdateCount = settledUpdates.length;

        yield* TestClock.adjust("30 seconds");
        yield* awaitUntil(
          () => harness.subagentUpdates().length > settledUpdateCount,
          "subagent re-open",
        );
        const reopened = harness.subagentUpdates()[settledUpdateCount];
        assert.equal(reopened?.subagent.status, "running");
        assert.equal(DateTime.toEpochMillis(reopened!.subagent.startedAt!), 1782622470000);
        assert.isNull(reopened!.subagent.completedAt);
        assert.isTrue(yield* harness.hasPendingBackgroundWork);

        yield* TestClock.adjust("30 seconds");
        yield* awaitUntil(() => {
          const updates = harness.subagentUpdates();
          const latest = updates[updates.length - 1];
          return (
            latest !== undefined &&
            latest.subagent.status === "completed" &&
            latest.subagent.result === "CODEX_RESUME_DONE"
          );
        }, "resumed subagent completion");
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
        assert.lengthOf(harness.terminalEvents(), 1);
        assert.lengthOf(harness.continuationRequests, 1);
        assert.include(harness.continuationRequests[0]?.detail, "CODEX_RESUME_DONE");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each(["completed", "failed"] as const)(
    "a subagent whose model is busy says so on its card until it is %s",
    (end) =>
      Effect.gen(function* () {
        const { entries } = resumeSubagentTranscript;
        const rootEnd = entries.findIndex(
          (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
        );
        const inbound = (method: string, params: object) => ({
          type: "emit_inbound" as const,
          label: `child/${method}`,
          frame: { method, params: { threadId: RESUME_CHILD_THREAD, ...params } },
        });
        const error = {
          message: "Reconnecting... 1/5",
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
          additionalDetails: "The model is busy",
        };
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-subagent-busy",
            entries: [
              ...entries.filter(
                (entry, index) =>
                  index <= rootEnd &&
                  (entry.type !== "emit_inbound" ||
                    (!entry.label?.includes(RESUME_CHILD_TURN_1) &&
                      !JSON.stringify(entry.frame).includes("child-first-answer"))),
              ),
              childTurnStarted(RESUME_CHILD_TURN_1),
              ...[1, 2].map((attempt) =>
                inbound("error", {
                  turnId: RESUME_CHILD_TURN_1,
                  willRetry: true,
                  error: { ...error, message: `Reconnecting... ${attempt}/5` },
                }),
              ),
              ...(end === "completed"
                ? [
                    inbound("item/agentMessage/delta", {
                      turnId: RESUME_CHILD_TURN_1,
                      itemId: "child-answer",
                      delta: "Here it is.",
                    }),
                  ]
                : []),
              inbound("turn/completed", {
                turn: {
                  ...makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: end }),
                  ...(end === "failed" ? { error } : {}),
                  completedAt: 1782622443,
                },
              }),
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-subagent-busy"),
            text: RESUME_PROMPT,
          }),
        );
        const card = () => harness.subagentUpdates().map((event) => event.subagent);
        yield* awaitUntil(() => card().at(-1)?.status === end, "the subagent ended");
        assert.deepEqual(
          [...new Set(card().flatMap(({ progress }) => progress ?? []))],
          ["The model is busy. Retrying (1/5).", "The model is busy. Retrying (2/5)."],
        );
        assert.isUndefined(card().at(-1)?.progress);
        if (end === "completed")
          assert.isTrue(
            card().some(
              ({ status, progress }, index) =>
                index > 0 &&
                status === "running" &&
                progress === undefined &&
                card()[index - 1]?.progress !== undefined,
            ),
            "the card goes on before the subagent ends",
          );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each(["completed", "interrupted"] as const)(
    "a delayed %s activity from the previous turn cannot settle a working subagent",
    (kind) =>
      Effect.gen(function* () {
        const { entries } = resumeSubagentTranscript;
        const first = entries.findIndex(
          (entry) =>
            entry.type === "emit_inbound" && entry.label === `turn/started/${RESUME_CHILD_TURN_1}`,
        );
        const rootEnd = entries.findIndex(
          (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
        );
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-subagent-late-activity",
            entries: [
              ...entries.slice(0, first + 1),
              childTurnCompleted(RESUME_CHILD_TURN_1),
              childTurnStarted(RESUME_CHILD_TURN_2),
              {
                type: "emit_inbound",
                frame: {
                  method: "item/completed",
                  params: {
                    threadId: RESUME_NATIVE_THREAD,
                    turnId: RESUME_NATIVE_TURN,
                    completedAtMs: 1782622449000,
                    item: {
                      type: "subAgentActivity",
                      id: "first-ended",
                      kind,
                      agentThreadId: RESUME_CHILD_THREAD,
                      agentPath: "/root/resume_agent",
                    },
                  },
                },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: RESUME_CHILD_THREAD,
                    turn: {
                      ...makeCodexReplayTurn({ id: RESUME_CHILD_TURN_2, status: "failed" }),
                      completedAt: 1782622480,
                      error: { message: "Second task failed", codexErrorInfo: "badRequest" },
                    },
                  },
                },
              },
              entries[rootEnd]!,
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-late-activity"),
            text: RESUME_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        const last = harness.subagentUpdates().at(-1)?.subagent;
        assert.equal(last?.status, "failed");
        assert.include(last?.result, "Second task failed");
      }).pipe(Effect.scoped, Effect.provide(replyLayers)),
  );

  it.effect("shows a subagent that its lead interrupted with new work as done, not stopped", () =>
    Effect.gen(function* () {
      const { entries } = resumeSubagentTranscript;
      const spawned = entries.findIndex(
        (entry) => entry.type === "emit_inbound" && entry.label?.includes("subAgentActivity"),
      );
      const rootAnswer = entries.findIndex(
        (entry) => entry.type === "emit_inbound" && entry.label === "item/completed/root-answer",
      );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-subagent-redirected",
          entries: [
            ...entries.slice(0, spawned + 1),
            childTurnStarted(RESUME_CHILD_TURN_1),
            {
              type: "emit_inbound",
              label: "child/interrupted",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_CHILD_THREAD,
                  turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "interrupted" }),
                },
              },
            },
            childTurnStarted(RESUME_CHILD_TURN_2),
            {
              type: "emit_inbound",
              label: "lead/send_input",
              frame: {
                method: "item/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turnId: RESUME_NATIVE_TURN,
                  completedAtMs: 1782622471000,
                  item: {
                    type: "collabAgentToolCall",
                    id: "call-redirect",
                    tool: "sendInput",
                    status: "completed",
                    prompt: "Do this instead.",
                    senderThreadId: RESUME_NATIVE_THREAD,
                    receiverThreadIds: [RESUME_CHILD_THREAD],
                    agentsStates: {
                      [RESUME_CHILD_THREAD]: { status: "interrupted", message: null },
                    },
                  },
                },
              },
            },
            childAgentMessage({
              id: "child-redirected-answer",
              text: "CODEX_REDIRECTED",
              turnId: RESUME_CHILD_TURN_2,
              completedAtMs: 1782622480000,
            }),
            childTurnCompleted(RESUME_CHILD_TURN_2),
            ...entries.slice(rootAnswer, rootAnswer + 2),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-subagent-redirected"),
          text: RESUME_PROMPT,
        }),
      );
      yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");
      const subagent = harness.subagentUpdates().at(-1)!.subagent;
      assert.equal(subagent.result, "CODEX_REDIRECTED");
      assert.equal(subagent.status, "completed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect.each(["started", "resumed after a restart"] as const)(
    "says which subagents of a chat Codex still has loaded, when they were %s",
    (how) =>
      Effect.gen(function* () {
        const rootEnd = resumeSubagentTranscript.entries.findIndex(
          (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
        );
        // As Codex 0.180 reports it: nothing else tells of the subagent in this process.
        const resumed = {
          type: "emit_inbound" as const,
          frame: {
            method: "item/completed",
            params: {
              item: {
                type: "collabAgentToolCall",
                id: "call-codex-resume-agent",
                tool: "resumeAgent",
                status: "completed",
                senderThreadId: RESUME_NATIVE_THREAD,
                receiverThreadIds: [RESUME_CHILD_THREAD],
                prompt: null,
                model: null,
                reasoningEffort: null,
                agentsStates: { [RESUME_CHILD_THREAD]: { status: "pendingInit", message: null } },
              },
              threadId: RESUME_NATIVE_THREAD,
              turnId: RESUME_NATIVE_TURN,
              completedAtMs: 1782622441000,
            },
          },
        };
        const entries =
          how === "started"
            ? resumeSubagentTranscript.entries.slice(0, rootEnd + 1)
            : [
                ...codexReplayPreamble({
                  nativeThreadId: RESUME_NATIVE_THREAD,
                  nativeTurnId: RESUME_NATIVE_TURN,
                  prompt: RESUME_PROMPT,
                }),
                resumed,
                resumeSubagentTranscript.entries[rootEnd]!,
              ];
        const nextId =
          1 +
          Math.max(
            ...entries.map((entry) =>
              entry.type === "expect_outbound"
                ? Number((entry.frame as { id?: number }).id ?? 0)
                : 0,
            ),
          );
        const page = (
          index: number,
          cursor: string | null,
          data: string[],
          next: string | null,
        ) => [
          {
            type: "expect_outbound" as const,
            label: "thread/loaded/list",
            frame: {
              id: nextId + index,
              method: "thread/loaded/list",
              params: cursor === null ? {} : { cursor },
            },
          },
          {
            type: "emit_inbound" as const,
            label: "thread/loaded/list",
            frame: { id: nextId + index, result: { data, nextCursor: next } },
          },
        ];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-loaded-subagents",
            entries: [
              ...entries,
              ...page(0, null, [RESUME_NATIVE_THREAD], "next"),
              ...page(1, "next", [RESUME_CHILD_THREAD], null),
              ...page(2, null, [RESUME_NATIVE_THREAD], null),
            ],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-loaded-subagents"),
            text: RESUME_PROMPT,
          }),
        );
        if (how === "started")
          yield* awaitUntil(
            () =>
              harness
                .subagentUpdates()
                .some((event) => event.subagent.result === "CODEX_FIRST_DONE"),
            "subagent result",
          );
        yield* TestClock.adjust("100 millis");
        yield* awaitUntil(() => harness.terminalEvents().length === 1, "root turn terminal");
        const loaded = (threadId: ThreadId) =>
          harness.runtime.loadedSubagents!(threadId).pipe(
            Effect.map((threads) => threads.map((thread) => thread.nativeThreadRef?.nativeId)),
          );
        assert.deepEqual(yield* loaded(harness.threadId), [RESUME_CHILD_THREAD]);
        assert.deepEqual(yield* loaded(harness.threadId), []);
        if (how !== "started") assert.lengthOf(harness.subagentUpdates(), 0);
        // A chat without subagents asks nothing.
        assert.deepEqual(yield* loaded(ThreadId.make("thread-without-subagents")), []);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("says why a subagent failed on its card, in its chat and to its lead", () =>
    Effect.gen(function* () {
      const reason = "The model 'gpt-9' does not exist.";
      const error = { message: reason, codexErrorInfo: "badRequest", additionalDetails: null };
      const { entries } = resumeSubagentTranscript;
      const rootEnd = entries.findIndex(
        (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
      );
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-subagent-failed",
          entries: [
            ...entries.filter(
              (entry, index) =>
                index <= rootEnd &&
                (entry.type !== "emit_inbound" ||
                  (!entry.label?.includes(RESUME_CHILD_TURN_1) &&
                    !JSON.stringify(entry.frame).includes("child-first-answer"))),
            ),
            childTurnStarted(RESUME_CHILD_TURN_1),
            {
              type: "emit_inbound",
              label: "child/failed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_CHILD_THREAD,
                  turn: {
                    ...makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "failed" }),
                    error,
                    completedAt: 1782622443,
                  },
                },
              },
            },
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-subagent-failed"),
          text: RESUME_PROMPT,
        }),
      );
      yield* awaitUntil(() => harness.continuationRequests.length === 1, "lead told of failure");
      const subagent = harness.subagentUpdates().at(-1)!.subagent;
      assert.equal(subagent.status, "failed");
      assert.equal(subagent.result, reason);
      assert.include(harness.continuationRequests[0]?.detail, reason);
      const failure = harness.events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert(failure?.type === "turn_item.updated" && failure.turnItem.type === "error");
      assert.equal(failure.turnItem.threadId, subagent.childThreadId!);
      assert.equal(failure.turnItem.failure.message, reason);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("rejects duplicate child starts across parent runs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const firstDone = yield* Deferred.make<void>();
        const resumed = yield* Deferred.make<void>();
        const secondTurn = "native-parent-resume-turn";
        const secondPrompt = "Resume the child.";
        const entries = [...resumeSubagentTranscript.entries];
        const resumeIndex = entries.findIndex(
          (e) => e.type === "emit_inbound" && e.label === `turn/started/${RESUME_CHILD_TURN_2}`,
        );
        const suffix = entries.splice(resumeIndex);
        for (const entry of codexReplayPreamble({
          nativeThreadId: RESUME_NATIVE_THREAD,
          nativeTurnId: secondTurn,
          prompt: secondPrompt,
        }).slice(-3)) {
          entries.push(
            entry.type === "expect_outbound" || entry.type === "emit_inbound"
              ? {
                  ...entry,
                  frame:
                    Predicate.isObject(entry.frame) && "id" in entry.frame
                      ? { ...entry.frame, id: 4 }
                      : entry.frame,
                }
              : entry,
          );
        }
        entries.push(childTurnStarted(RESUME_CHILD_TURN_1));
        entries.push(...suffix);
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "codex-cross-run-resume",
            entries,
          }),
          (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(firstDone, undefined)
              : event.type === "subagent.updated" && event.subagent.runId === "run-cross-run-second"
                ? Deferred.succeed(resumed, undefined)
                : Effect.void,
        );
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("cross-run-first"),
            text: RESUME_PROMPT,
          }),
        );
        yield* TestClock.adjust("100 millis");
        yield* Deferred.await(firstDone);
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("cross-run-second"),
            text: secondPrompt,
          }),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
        });
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(resumed);
        const row = harness
          .subagentUpdates()
          .find((e) => e.subagent.runId === "run-cross-run-second")?.subagent;
        assert.equal(row?.status, "running");
        assert.equal(row?.parentNodeId, "node-cross-run-second");
        assert.isNull(row?.completedAt);
        assert.isNotNull(row?.startedAt);
        assert.equal(DateTime.toEpochMillis(row!.startedAt!), 1782622470000);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each([
    ["pendingInit", "pending"],
    ["running", "running"],
    ["interrupted", "interrupted"],
    ["shutdown", "cancelled"],
    ["notFound", "failed"],
    ["errored", "failed"],
    ["completed", "completed"],
    ["activity-completed", "completed"],
    ["late-activity-completed", "completed"],
    ["stale-running", "completed"],
    ["duplicate-completed", "completed"],
  ] as const)(
    "normalizes subagent %s without losing its lifecycle",
    ([nativeStatus, expectedStatus]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const marker = yield* Deferred.make<void>();
          const firstCompletion = yield* Deferred.make<void>();
          const stateEntry = (
            status: string,
            id: string,
          ): Extract<CodexReplay.CodexAppServerReplayEntry, { type: "emit_inbound" }> => ({
            type: "emit_inbound",
            label: id,
            frame: {
              method: "item/completed",
              params: {
                threadId: RESUME_NATIVE_THREAD,
                turnId: RESUME_NATIVE_TURN,
                item: {
                  type: "collabAgentToolCall",
                  id,
                  tool: "listAgents",
                  status: "completed",
                  senderThreadId: RESUME_NATIVE_THREAD,
                  receiverThreadIds: [RESUME_CHILD_THREAD],
                  agentsStates: {
                    [RESUME_CHILD_THREAD]: {
                      status,
                      message:
                        nativeStatus === "completed"
                          ? "Done \ue200cite\ue202turn0search0\ue201."
                          : null,
                    },
                  },
                },
              },
            },
          });
          const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [
            ...codexReplayPreamble({
              nativeThreadId: RESUME_NATIVE_THREAD,
              nativeTurnId: RESUME_NATIVE_TURN,
              prompt: RESUME_PROMPT,
            }),
            resumeSubagentTranscript.entries.find(
              (e) =>
                e.type === "emit_inbound" && e.label === "item/completed/subAgentActivity-started",
            )!,
          ];
          if (nativeStatus === "late-activity-completed") {
            entries.push(
              resumeSubagentTranscript.entries.find(
                (e) => e.type === "emit_inbound" && e.label === "turn/completed/root",
              )!,
            );
          }
          if (nativeStatus === "activity-completed" || nativeStatus === "late-activity-completed") {
            entries.push({
              type: "emit_inbound",
              label: "activity-done",
              frame: {
                method: "item/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turnId: RESUME_NATIVE_TURN,
                  item: {
                    type: "subAgentActivity",
                    id: "activity-done",
                    kind: "completed",
                    agentThreadId: RESUME_CHILD_THREAD,
                    agentPath: "/root/resume_agent",
                  },
                },
              },
            });
          } else if (nativeStatus === "stale-running" || nativeStatus === "duplicate-completed") {
            entries.push(stateEntry("completed", "child-completed"), {
              ...stateEntry(
                nativeStatus === "stale-running" ? "running" : "completed",
                "trailing-snapshot",
              ),
              afterMs: 100,
            });
          } else {
            entries.push(stateEntry(nativeStatus, "status-update"));
          }
          // A known child's turn provides a receipt even after the parent context is released.
          if (nativeStatus === "late-activity-completed") {
            entries.push({
              type: "emit_inbound",
              label: "late-marker",
              frame: {
                method: "turn/started",
                params: {
                  threadId: RESUME_CHILD_THREAD,
                  turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "inProgress" }),
                },
              },
            });
          } else {
            entries.push({
              type: "emit_inbound",
              label: "marker",
              frame: {
                method: "item/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turnId: RESUME_NATIVE_TURN,
                  item: {
                    type: "agentMessage",
                    id: "marker",
                    text: "LIFECYCLE_MARKER",
                    phase: "final_answer",
                    memoryCitation: null,
                  },
                },
              },
            });
          }
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({ scenario: `subagent-${nativeStatus}`, entries }),
            (event) =>
              (event.type === "message.updated" && event.message.text === "LIFECYCLE_MARKER") ||
              (nativeStatus === "late-activity-completed" &&
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === RESUME_CHILD_TURN_1)
                ? Deferred.succeed(marker, undefined)
                : event.type === "subagent.updated" && event.subagent.status === "completed"
                  ? Deferred.succeed(firstCompletion, undefined)
                  : Effect.void,
          );
          yield* harness.runtime.startTurn(
            makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`subagent-${nativeStatus}`),
              text: RESUME_PROMPT,
            }),
          );
          if (nativeStatus === "stale-running" || nativeStatus === "duplicate-completed") {
            yield* Deferred.await(firstCompletion);
            yield* TestClock.adjust("100 millis");
          }
          yield* Deferred.await(marker);
          const latest = harness.subagentUpdates().at(-1)!.subagent;
          assert.equal(latest.status, expectedStatus);
          if (nativeStatus === "completed") assert.equal(latest.result, "Done.");
          if (nativeStatus === "duplicate-completed") {
            const first = harness.subagentUpdates().find((e) => e.subagent.status === "completed")!;
            assert.equal(
              DateTime.toEpochMillis(latest.completedAt!),
              DateTime.toEpochMillis(first.subagent.completedAt!),
            );
          }
        }).pipe(
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
      ),
  );

  const codexReplayThreadResult = (input: {
    readonly nativeThreadId: string;
    readonly forkedFromId: string | null;
  }) => ({
    thread: {
      id: input.nativeThreadId,
      sessionId: input.nativeThreadId,
      forkedFromId: input.forkedFromId,
      preview: "",
      ephemeral: false,
      modelProvider: "openai",
      createdAt: 1782622440,
      updatedAt: 1782622440,
      status: { type: "idle" },
      path: `/tmp/${input.nativeThreadId}.jsonl`,
      cwd: "/workspace",
      cliVersion: "0.144.0",
      source: "vscode",
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
    },
    model: "gpt-5.4",
    modelProvider: "openai",
    serviceTier: null,
    cwd: "/workspace",
    instructionSources: [],
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    reasoningEffort: "medium",
  });

  const errorCauseChainText = (error: unknown): string =>
    error instanceof Error ? `${error.message} ${errorCauseChainText(error.cause)}` : String(error);

  const codexReplaySourceTurn = (input: {
    readonly id: string;
    readonly ordinal: number;
    readonly nativeId: string | null;
    readonly providerThreadId: ProviderThreadId;
    readonly now: DateTime.Utc;
  }): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(input.id),
    providerThreadId: input.providerThreadId,
    nodeId: NodeId.make(`node-${input.id}`),
    runAttemptId: RunAttemptId.make(`run-attempt-${input.id}`),
    nativeTurnRef:
      input.nativeId === null
        ? { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId: null, strength: "none" }
        : {
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeId: input.nativeId,
            strength: "strong",
          },
    ordinal: input.ordinal,
    status: "completed",
    startedAt: input.now,
    completedAt: input.now,
  });

  /** Undoes the one turn of a thread; `reported` arrives before Codex answers. */
  const undoOnlyTurnEntries = (
    { nativeThreadId, nativeTurnId }: Record<"nativeThreadId" | "nativeTurnId", string>,
    ...reported: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>
  ): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => {
    const request = (id: number, method: string, params: unknown, result: unknown) => [
      { type: "expect_outbound" as const, frame: { id, method, params } },
      ...(method === "thread/revert" ? reported : []),
      { type: "emit_inbound" as const, frame: { id, result } },
    ];
    return [
      ...request(
        4,
        "thread/read",
        { threadId: nativeThreadId, includeTurns: false },
        { thread: { id: nativeThreadId, historyMode: "paginated", status: { type: "idle" } } },
      ),
      ...request(
        5,
        "thread/turns/list",
        {
          threadId: nativeThreadId,
          cursor: null,
          limit: 1,
          sortDirection: "desc",
          itemsView: "summary",
        },
        {
          data: [{ id: nativeTurnId, items: [], status: "completed", error: null }],
          nextCursor: null,
        },
      ),
      ...request(
        6,
        "thread/revert",
        { threadId: nativeThreadId, beforeTurnId: nativeTurnId },
        codexReplayThreadResult({ nativeThreadId, forkedFromId: null }),
      ),
    ];
  };

  it.effect("does not wake a chat about the command its undone turn left running", () =>
    Effect.gen(function* () {
      const nativeThreadId = "undone-command-thread";
      const nativeTurnId = "undone-command-turn";
      const command = (status: "inProgress" | "failed") => ({
        type: "emit_inbound" as const,
        label: `command ${status}`,
        frame: {
          method: status === "failed" ? "item/completed" : "item/started",
          params: {
            threadId: nativeThreadId,
            turnId: nativeTurnId,
            startedAtMs: 1782622440500,
            completedAtMs: 1782622440500,
            item: {
              type: "commandExecution",
              id: "undone-command",
              command: "pnpm dev",
              cwd: "/workspace",
              processId: "4242",
              source: "unifiedExecStartup",
              status,
              commandActions: [],
              aggregatedOutput: null,
              exitCode: status === "failed" ? -1 : null,
              durationMs: null,
            },
          },
        },
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "undone-command",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Start the app." }),
            command("inProgress"),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
            // Codex ends the thread's commands itself and reports them before it answers.
            ...undoOnlyTurnEntries({ nativeThreadId, nativeTurnId }, command("failed")),
          ],
        }),
      );
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("undone-command-attempt"),
          text: "Start the app.",
        }),
      );
      yield* harness.firstTerminal;
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
      yield* harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("start"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [
          codexReplaySourceTurn({
            id: "undone",
            ordinal: 1,
            nativeId: nativeTurnId,
            providerThreadId: harness.providerThread.id,
            now,
          }),
        ],
      });
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
      assert.deepEqual(harness.continuationRequests, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  // Real Codex 0.180 lets the subagents of a reverted turn work on.
  it.effect.each([
    { history: "its own", dropsInjectedHistory: false },
    { history: "injected", dropsInjectedHistory: true },
  ])("stops the subagents of an undone turn ($history history)", ({ dropsInjectedHistory }) =>
    Effect.gen(function* () {
      const root = { nativeThreadId: "undone-lead", nativeTurnId: "undone-lead-turn" };
      const child = { childThreadId: "undone-child", childTurnId: "undone-child-turn" };
      const completed = (threadId: string, id: string, status: "completed" | "interrupted") => ({
        type: "emit_inbound" as const,
        frame: {
          method: "turn/completed",
          params: { threadId, turn: makeCodexReplayTurn({ id, status }) },
        },
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "undone-subagent",
          entries: [
            ...codexReplayPreamble({ ...root, prompt: "Delegate it." }),
            ...childStartedEntries({
              rootThreadId: root.nativeThreadId,
              rootTurnId: root.nativeTurnId,
              ...child,
            }),
            completed(root.nativeThreadId, root.nativeTurnId, "completed"),
            ...(dropsInjectedHistory
              ? [
                  {
                    type: "expect_outbound" as const,
                    frame: {
                      id: 4,
                      method: "thread/turns/list",
                      params: {
                        threadId: root.nativeThreadId,
                        cursor: null,
                        limit: 100,
                        sortDirection: "desc",
                        itemsView: "summary",
                      },
                    },
                  },
                  {
                    type: "emit_inbound" as const,
                    frame: {
                      id: 4,
                      result: {
                        data: [
                          { id: root.nativeTurnId, items: [], status: "completed", error: null },
                        ],
                        nextCursor: null,
                      },
                    },
                  },
                ]
              : undoOnlyTurnEntries(root)),
            {
              type: "expect_outbound",
              frame: {
                id: dropsInjectedHistory ? 5 : 7,
                method: "turn/interrupt",
                params: { threadId: child.childThreadId, turnId: child.childTurnId },
              },
            },
            completed(child.childThreadId, child.childTurnId, "interrupted"),
            { type: "emit_inbound", frame: { id: dropsInjectedHistory ? 5 : 7, result: {} } },
          ],
        }),
      );
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("undone-subagent-attempt"),
          text: "Delegate it.",
        }),
      );
      yield* harness.firstTerminal;
      yield* harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("start"),
          appRunOrdinal: 0,
        },
        dropsInjectedHistory,
        providerThreadTurns: [
          codexReplaySourceTurn({
            id: "undone",
            ordinal: 1,
            nativeId: root.nativeTurnId,
            providerThreadId: harness.providerThread.id,
            now,
          }),
        ],
      });
      yield* awaitUntil(
        () => harness.subagentUpdates().at(-1)?.subagent.status === "interrupted",
        "stopped subagent",
      );
      assert.deepEqual(harness.continuationRequests, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect("fails honestly when rolling back a legacy Codex thread", () =>
    Effect.gen(function* () {
      const nativeThreadId = "legacy-rollback-thread";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "legacy-rollback-turn",
        prompt: "unused",
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-legacy-rollback",
        entries: [
          ...preamble.slice(0, 5),
          {
            type: "expect_outbound",
            label: "thread/read",
            frame: {
              id: 3,
              method: "thread/read",
              params: { threadId: nativeThreadId, includeTurns: false },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/read",
            frame: {
              id: 3,
              result: { thread: { id: nativeThreadId, historyMode: "legacy" } },
            },
          },
        ],
      });
      const outbound: Array<string> = [];
      const harness = yield* makeCodexReplayHarness(
        transcript,
        () => Effect.void,
        (method) =>
          Effect.sync(() => {
            outbound.push(method);
          }),
      );
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });
      const secondTurn = codexReplaySourceTurn({
        id: "provider-turn-second",
        ordinal: 2,
        nativeId: "native-turn-second",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const error = yield* Effect.flip(
        harness.runtime.rollbackThread({
          providerThread: harness.providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-legacy-rollback"),
            appRunOrdinal: 1,
            providerTurn: firstTurn,
          },
          providerThreadTurns: [firstTurn, secondTurn],
        }),
      );

      assert.instanceOf(error, ProviderAdapter.ProviderAdapterRollbackThreadError);
      assert.include(
        errorCauseChainText(error),
        "legacy",
        "legacy rollback must surface an honest unsupported-history failure",
      );
      assert.notInclude(
        outbound,
        "thread/rollback",
        "thread/rollback must not be sent to a legacy Codex thread",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect.each([
    "first rollback",
    "already reverted",
    "missing removed ID",
    "retry with missing removed ID",
  ] as const)("clears context and preserves the retained Codex turn on %s", (scenario) =>
    Effect.gen(function* () {
      const nativeThreadId = "context-rollback";
      const alreadyReverted =
        scenario === "already reverted" || scenario === "retry with missing removed ID";
      const missingId = scenario.includes("missing removed ID");

      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "unused",
        prompt: "unused",
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "context-rollback",
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/read",
              frame: {
                id: 3,
                method: "thread/read",
                params: { threadId: nativeThreadId, includeTurns: false },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/read",
              frame: {
                id: 3,
                result: {
                  thread: {
                    id: nativeThreadId,
                    historyMode: "paginated",
                    status: { type: "idle" },
                  },
                },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/turns/list",
              frame: {
                id: 4,
                method: "thread/turns/list",
                params: {
                  threadId: nativeThreadId,
                  cursor: null,
                  limit: 2,
                  sortDirection: "desc",
                  itemsView: "summary",
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/turns/list",
              frame: {
                id: 4,
                result: {
                  data: [
                    {
                      id: alreadyReverted ? "first" : "second",
                      items: [],
                      status: "completed",
                      error: null,
                    },
                    ...(!alreadyReverted
                      ? [{ id: "first", items: [], status: "completed", error: null }]
                      : []),
                  ],
                  nextCursor: null,
                },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/revert",
              frame: {
                id: 5,
                method: alreadyReverted ? "thread/read" : "thread/revert",
                params: alreadyReverted
                  ? { threadId: nativeThreadId, includeTurns: false }
                  : { threadId: nativeThreadId, beforeTurnId: "second" },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/revert",
              frame: {
                id: 5,
                result: codexReplayThreadResult({
                  nativeThreadId: nativeThreadId,
                  forkedFromId: null,
                }),
              },
            },
          ],
        }),
      );
      const now = yield* DateTime.now;
      const first = codexReplaySourceTurn({
        id: "first",
        ordinal: 1,
        nativeId: "first",
        providerThreadId: harness.providerThread.id,
        now,
      });
      const second = codexReplaySourceTurn({
        id: "second",
        ordinal: 2,
        nativeId: missingId ? null : "second",
        providerThreadId: harness.providerThread.id,
        now,
      });
      const result = yield* harness.runtime.rollbackThread({
        providerThread: {
          ...harness.providerThread,
          nativeMetadata: { codexAdditionalContextDigest: "stale", itemIdentityVersion: 2 },
        },
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("context-rollback"),
          appRunOrdinal: 1,
          providerTurn: first,
        },
        providerThreadTurns: [first, second],
      });
      assert.equal(result.providerThread.nativeThreadRef?.nativeId, nativeThreadId);
      assert.deepEqual(result.providerThread.nativeMetadata, { itemIdentityVersion: 2 });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect.each([
    { name: "after the turn it keeps", kept: "own", lastTurnId: "first" },
    { name: "after the turns it was imported with", kept: "imported", lastTurnId: "imported" },
    { name: "when nothing is left", kept: "nothing", lastTurnId: undefined },
  ] as const)("cuts injected history out of a Codex session $name", ({ kept, lastTurnId }) =>
    Effect.gen(function* () {
      const nativeThreadId = "injected-history";
      const list = [
        {
          type: "expect_outbound" as const,
          frame: {
            id: 3,
            method: "thread/turns/list",
            params: {
              threadId: nativeThreadId,
              cursor: null,
              limit: 100,
              sortDirection: "desc",
              itemsView: "summary",
            },
          },
        },
        {
          type: "emit_inbound" as const,
          frame: {
            id: 3,
            result: {
              data: ["second", "first", ...(kept === "imported" ? ["imported"] : [])].map((id) => ({
                id,
                items: [],
                status: "completed",
                error: null,
              })),
              nextCursor: null,
            },
          },
        },
      ];
      const id = kept === "own" ? 3 : 4;
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "injected-history",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "unused",
            }).slice(0, 5),
            ...(kept === "own" ? [] : list),
            ...(lastTurnId === undefined
              ? []
              : [
                  {
                    type: "expect_outbound" as const,
                    frame: {
                      id,
                      method: "thread/fork",
                      params: {
                        threadId: nativeThreadId,
                        lastTurnId,
                        config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                      },
                    },
                  },
                  {
                    type: "emit_inbound" as const,
                    frame: {
                      id,
                      result: codexReplayThreadResult({
                        nativeThreadId: "without-injected-history",
                        forkedFromId: nativeThreadId,
                      }),
                    },
                  },
                ]),
          ],
        }),
      );
      const now = yield* DateTime.now;
      const [first, second] = ["first", "second"].map((nativeId, index) =>
        codexReplaySourceTurn({
          id: nativeId,
          ordinal: index + 1,
          nativeId,
          providerThreadId: harness.providerThread.id,
          now,
        }),
      ) as [OrchestrationV2ProviderTurn, OrchestrationV2ProviderTurn];
      const checkpointId = CheckpointId.make("injected-history");
      const { providerThread } = yield* harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target:
          kept === "own"
            ? { type: "provider_turn", checkpointId, appRunOrdinal: 1, providerTurn: first }
            : { type: "thread_start", checkpointId, appRunOrdinal: 0 },
        providerThreadTurns: [first, second],
        dropsInjectedHistory: true,
      });
      assert.equal(providerThread.id, harness.providerThread.id);
      assert.equal(
        providerThread.nativeThreadRef?.nativeId,
        lastTurnId === undefined ? undefined : "without-injected-history",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect.each(["partial", "retried", "unidentified"] as const)(
    "preserves imported Codex turns at thread start (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const nativeThreadId = "imported-history";
        const noIds = scenario === "unidentified";
        const alreadyReverted = scenario === "retried";
        const liveIds = alreadyReverted ? ["imported"] : ["second", "imported"];
        const calls: string[] = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "imported-history",
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId: "unused",
                prompt: "unused",
              }).slice(0, 5),
              ...(!noIds
                ? [
                    {
                      type: "expect_outbound" as const,
                      frame: {
                        id: 3,
                        method: "thread/read",
                        params: { threadId: nativeThreadId, includeTurns: false },
                      },
                    },
                    {
                      type: "emit_inbound" as const,
                      frame: {
                        id: 3,
                        result: {
                          thread: {
                            id: nativeThreadId,
                            historyMode: "paginated",
                            status: { type: "idle" },
                          },
                        },
                      },
                    },
                    {
                      type: "expect_outbound" as const,
                      frame: {
                        id: 4,
                        method: "thread/turns/list",
                        params: {
                          threadId: nativeThreadId,
                          cursor: null,
                          limit: 2,
                          sortDirection: "desc",
                          itemsView: "summary",
                        },
                      },
                    },
                    {
                      type: "emit_inbound" as const,
                      frame: {
                        id: 4,
                        result: {
                          data: liveIds.map((id) => ({
                            id,
                            items: [],
                            status: "completed",
                            error: null,
                          })),
                          nextCursor: null,
                        },
                      },
                    },
                    {
                      type: "expect_outbound" as const,
                      frame: {
                        id: 5,
                        method: alreadyReverted ? "thread/read" : "thread/revert",
                        params: alreadyReverted
                          ? { threadId: nativeThreadId, includeTurns: false }
                          : { threadId: nativeThreadId, beforeTurnId: "second" },
                      },
                    },
                    {
                      type: "emit_inbound" as const,
                      frame: {
                        id: 5,
                        result: codexReplayThreadResult({ nativeThreadId, forkedFromId: null }),
                      },
                    },
                  ]
                : []),
            ],
          }),
          undefined,
          (method) =>
            Effect.sync(() => {
              calls.push(method);
            }),
        );
        const now = yield* DateTime.now;
        const rollback = harness.runtime.rollbackThread({
          providerThread: harness.providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: ["first", "second"].map((id, ordinal) =>
            codexReplaySourceTurn({
              id,
              ordinal,
              nativeId: noIds ? null : id,
              providerThreadId: harness.providerThread.id,
              now,
            }),
          ),
        });
        if (noIds) {
          const failure = yield* Effect.flip(rollback);
          assert.include(errorCauseChainText(failure), "no recorded native turn IDs");
          assert.notInclude(calls, "thread/fork");
        } else {
          const result = yield* rollback;
          assert.equal(result.providerThread.nativeThreadRef?.nativeId, nativeThreadId);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect.each([false])(
    "reloads an unloaded Codex thread in its own workspace before rolling back (loaded: %s)",
    (loaded) =>
      Effect.gen(function* () {
        const nativeThreadId = "context-rollback";
        const reloads: unknown[] = [];
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused",
          prompt: "unused",
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "context-rollback",
            entries: [
              ...preamble.slice(0, 5),
              {
                type: "expect_outbound",
                label: "thread/read",
                frame: {
                  id: 3,
                  method: "thread/read",
                  params: { threadId: nativeThreadId, includeTurns: false },
                },
              },
              {
                type: "emit_inbound",
                label: "thread/read",
                frame: {
                  id: 3,
                  result: {
                    thread: {
                      id: nativeThreadId,
                      historyMode: "paginated",
                      status: { type: loaded ? "idle" : "notLoaded" },
                    },
                  },
                },
              },
              ...(loaded
                ? []
                : [
                    {
                      type: "expect_outbound" as const,
                      label: "reload rollback chat",
                      frame: {
                        id: 4,
                        method: "thread/resume",
                        params: {
                          threadId: nativeThreadId,
                          excludeTurns: true,
                          model: "rollback-model",
                          cwd: "/rollback-workspace",
                          config: {
                            ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                            "shell_environment_policy.set.T3CODE_THREAD_ID":
                              "thread-context-rollback",
                          },
                        },
                      },
                    },
                    {
                      type: "emit_inbound" as const,
                      label: "reloaded",
                      frame: {
                        id: 4,
                        result: codexReplayThreadResult({ nativeThreadId, forkedFromId: null }),
                      },
                    },
                  ]),
              {
                type: "expect_outbound",
                label: "thread/turns/list",
                frame: {
                  id: loaded ? 4 : 5,
                  method: "thread/turns/list",
                  params: {
                    threadId: nativeThreadId,
                    cursor: null,
                    limit: 2,
                    sortDirection: "desc",
                    itemsView: "summary",
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "thread/turns/list",
                frame: {
                  id: loaded ? 4 : 5,
                  result: {
                    data: ["second", "first"].map((id) => ({
                      id,
                      items: [],
                      status: "completed",
                      error: null,
                    })),
                    nextCursor: null,
                  },
                },
              },
              {
                type: "expect_outbound",
                label: "thread/revert",
                frame: {
                  id: loaded ? 5 : 6,
                  method: "thread/revert",
                  params: { threadId: nativeThreadId, beforeTurnId: "second" },
                },
              },
              {
                type: "emit_inbound",
                label: "thread/revert",
                frame: {
                  id: loaded ? 5 : 6,
                  result: codexReplayThreadResult({ nativeThreadId, forkedFromId: null }),
                },
              },
            ],
          }),
          () => Effect.void,
          (method, params) =>
            Effect.sync(() => {
              if (method === "thread/resume") reloads.push(params);
            }),
        );
        const now = yield* DateTime.now;
        const first = codexReplaySourceTurn({
          id: "first",
          ordinal: 1,
          nativeId: "first",
          providerThreadId: harness.providerThread.id,
          now,
        });
        const second = codexReplaySourceTurn({
          id: "second",
          ordinal: 2,
          nativeId: "second",
          providerThreadId: harness.providerThread.id,
          now,
        });
        const result = yield* harness.runtime.rollbackThread({
          modelSelection: { ...CODEX_TEST_MODEL_SELECTION, model: "rollback-model" },
          runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, cwd: "/rollback-workspace" },
          providerThread: {
            ...harness.providerThread,
            nativeMetadata: { codexAdditionalContextDigest: "stale", itemIdentityVersion: 2 },
          },
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("context-rollback"),
            appRunOrdinal: 1,
            providerTurn: first,
          },
          providerThreadTurns: [first, second],
        });
        assert.lengthOf(reloads, loaded ? 0 : 1);
        if (!loaded)
          assert.deepInclude(reloads[0], { model: "rollback-model", cwd: "/rollback-workspace" });
        assert.deepEqual(result.providerThread.nativeMetadata, { itemIdentityVersion: 2 });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect(
    "falls back to fork-local thread/revert on paginated history when the source turn lacks a native reference",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "fallback-source-thread";
        const forkThreadId = "fallback-fork-thread";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "fallback-source-turn",
          prompt: "unused",
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-fork-paginated-fallback",
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/fork",
              frame: {
                id: 3,
                method: "thread/fork",
                params: { threadId: nativeThreadId, config: CodexAdapterV2.CODEX_THREAD_CONFIG },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/fork",
              frame: {
                id: 3,
                result: codexReplayThreadResult({
                  nativeThreadId: forkThreadId,
                  forkedFromId: nativeThreadId,
                }),
              },
            },
            {
              type: "expect_outbound",
              label: "thread/read",
              frame: {
                id: 4,
                method: "thread/read",
                params: { threadId: forkThreadId, includeTurns: false },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/read",
              frame: {
                id: 4,
                result: { thread: { id: forkThreadId, historyMode: "paginated" } },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/turns/list",
              frame: {
                id: 5,
                method: "thread/turns/list",
                params: {
                  threadId: forkThreadId,
                  cursor: null,
                  limit: 1,
                  sortDirection: "desc",
                  itemsView: "summary",
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/turns/list",
              frame: {
                id: 5,
                result: {
                  data: [{ id: "native-turn-second", items: [], status: "completed", error: null }],
                  nextCursor: null,
                },
              },
            },
            {
              type: "expect_outbound",
              label: "thread/revert",
              frame: {
                id: 6,
                method: "thread/revert",
                params: { threadId: forkThreadId, beforeTurnId: "native-turn-second" },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/revert",
              frame: {
                id: 6,
                result: codexReplayThreadResult({
                  nativeThreadId: forkThreadId,
                  forkedFromId: null,
                }),
              },
            },
          ],
        });
        const outbound: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              outbound.push(method);
            }),
        );
        const now = yield* DateTime.now;
        const firstTurn = codexReplaySourceTurn({
          id: "provider-turn-first",
          ordinal: 1,
          nativeId: null,
          providerThreadId: harness.providerThread.id,
          now,
        });
        const secondTurn = codexReplaySourceTurn({
          id: "provider-turn-second",
          ordinal: 2,
          nativeId: "native-turn-second",
          providerThreadId: harness.providerThread.id,
          now,
        });

        const forkedProviderThread = yield* harness.runtime.forkThread({
          sourceProviderThread: harness.providerThread,
          sourceProviderTurns: [firstTurn, secondTurn],
          providerTurnId: firstTurn.id,
          targetThreadId: ThreadId.make("thread-fork-paginated-fallback-target"),
        });

        assert.equal(forkedProviderThread.nativeThreadRef?.nativeId, forkThreadId);
        assert.notEqual(forkedProviderThread.id, harness.providerThread.id);
        assert.equal(forkedProviderThread.forkedFrom?.providerTurnId, firstTurn.id);
        assert.deepEqual(outbound.slice(-2), ["thread/turns/list", "thread/revert"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect(
    "audit: Codex forkThread preserves codexAdditionalContextDigest so the first forked turn does not re-send unchanged additionalContext",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "codex-fork-digest-source";
        const forkThreadId = "codex-fork-digest-target";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "codex-fork-digest-turn-1",
          prompt: "unused",
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-fork-preserves-digest",
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/fork",
              frame: {
                id: 3,
                method: "thread/fork",
                params: { threadId: nativeThreadId, config: CodexAdapterV2.CODEX_THREAD_CONFIG },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/fork",
              frame: {
                id: 3,
                result: codexReplayThreadResult({
                  nativeThreadId: forkThreadId,
                  forkedFromId: nativeThreadId,
                }),
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const sourceWithDigest: OrchestrationV2ProviderThread = {
          ...harness.providerThread,
          nativeMetadata: {
            ...harness.providerThread.nativeMetadata,
            codexAdditionalContextDigest: "a".repeat(64),
          },
        };
        const forked = yield* harness.runtime.forkThread({
          sourceProviderThread: sourceWithDigest,
          targetThreadId: ThreadId.make("thread-codex-fork-digest-target"),
        });
        assert.equal(
          forked.nativeMetadata?.codexAdditionalContextDigest,
          "a".repeat(64),
          "forked Codex provider thread must inherit codexAdditionalContextDigest so the first turn on the fork does not re-send unchanged additionalContext",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("a Codex fork that cuts later turns resends the additional context", () =>
    Effect.gen(function* () {
      const nativeThreadId = "codex-fork-cut-source";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "codex-fork-cut-turn-1",
        prompt: "unused",
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-fork-cut-drops-digest",
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/fork",
              frame: {
                id: 3,
                method: "thread/fork",
                params: {
                  threadId: nativeThreadId,
                  lastTurnId: "native-turn-1",
                  config: CodexAdapterV2.CODEX_THREAD_CONFIG,
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/fork",
              frame: {
                id: 3,
                result: codexReplayThreadResult({
                  nativeThreadId: "codex-fork-cut-target",
                  forkedFromId: nativeThreadId,
                }),
              },
            },
          ],
        }),
      );
      const now = yield* DateTime.now;
      const turn = (ordinal: number): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`provider-turn-${ordinal}`),
        providerThreadId: harness.providerThread.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: RunAttemptId.make(`run-attempt-${ordinal}`),
        nativeTurnRef: {
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeId: `native-turn-${ordinal}`,
          strength: "strong",
        },
        ordinal,
        status: "completed",
        startedAt: now,
        completedAt: now,
      });
      const forked = yield* harness.runtime.forkThread({
        sourceProviderThread: {
          ...harness.providerThread,
          nativeMetadata: { codexAdditionalContextDigest: "a".repeat(64) },
        },
        sourceProviderTurns: [turn(1), turn(2)],
        providerTurnId: ProviderTurnId.make("provider-turn-1"),
        targetThreadId: ThreadId.make("thread-codex-fork-cut-target"),
      });
      // Turn 2 may be the one that delivered the current context.
      assert.isUndefined(forked.nativeMetadata?.codexAdditionalContextDigest);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  it.effect(
    "fails honestly when a legacy fork cannot honor a source turn without a native reference",
    () =>
      Effect.gen(function* () {
        const nativeThreadId = "legacy-fallback-source-thread";
        const forkThreadId = "legacy-fallback-fork-thread";
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "legacy-fallback-source-turn",
          prompt: "unused",
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "codex-fork-legacy-fallback",
          entries: [
            ...preamble.slice(0, 5),
            {
              type: "expect_outbound",
              label: "thread/fork",
              frame: {
                id: 3,
                method: "thread/fork",
                params: { threadId: nativeThreadId, config: CodexAdapterV2.CODEX_THREAD_CONFIG },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/fork",
              frame: {
                id: 3,
                result: codexReplayThreadResult({
                  nativeThreadId: forkThreadId,
                  forkedFromId: nativeThreadId,
                }),
              },
            },
            {
              type: "expect_outbound",
              label: "thread/read",
              frame: {
                id: 4,
                method: "thread/read",
                params: { threadId: forkThreadId, includeTurns: false },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/read",
              frame: {
                id: 4,
                result: { thread: { id: forkThreadId, historyMode: "legacy" } },
              },
            },
          ],
        });
        const outbound: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              outbound.push(method);
            }),
        );
        const now = yield* DateTime.now;
        const firstTurn = codexReplaySourceTurn({
          id: "provider-turn-first",
          ordinal: 1,
          nativeId: null,
          providerThreadId: harness.providerThread.id,
          now,
        });
        const secondTurn = codexReplaySourceTurn({
          id: "provider-turn-second",
          ordinal: 2,
          nativeId: "native-turn-second",
          providerThreadId: harness.providerThread.id,
          now,
        });

        const error = yield* Effect.flip(
          harness.runtime.forkThread({
            sourceProviderThread: harness.providerThread,
            sourceProviderTurns: [firstTurn, secondTurn],
            providerTurnId: firstTurn.id,
            targetThreadId: ThreadId.make("thread-fork-legacy-fallback-target"),
          }),
        );

        assert.instanceOf(error, ProviderAdapter.ProviderAdapterForkThreadError);
        assert.include(
          errorCauseChainText(error),
          "legacy",
          "the missing-native-reference fallback must name the legacy limitation",
        );
        assert.notInclude(
          outbound,
          "thread/rollback",
          "thread/rollback must not be sent to a legacy Codex fork",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
  );

  it.effect("propagates native thread/fork failures as typed fork errors", () =>
    Effect.gen(function* () {
      const nativeThreadId = "fork-failure-source-thread";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "fork-failure-source-turn",
        prompt: "unused",
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-fork-request-failure",
        entries: [
          ...preamble.slice(0, 5),
          {
            type: "expect_outbound",
            label: "thread/fork",
            frame: {
              id: 3,
              method: "thread/fork",
              params: {
                threadId: nativeThreadId,
                lastTurnId: "native-turn-first",
                config: CodexAdapterV2.CODEX_THREAD_CONFIG,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "thread/fork",
            frame: { id: 3, error: { code: -32000, message: "fork exploded" } },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const error = yield* Effect.flip(
        harness.runtime.forkThread({
          sourceProviderThread: harness.providerThread,
          sourceProviderTurns: [firstTurn],
          providerTurnId: firstTurn.id,
          targetThreadId: ThreadId.make("thread-fork-failure-target"),
        }),
      );

      assert.instanceOf(error, ProviderAdapter.ProviderAdapterForkThreadError);
      assert.include(errorCauseChainText(error), "fork exploded");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
      ),
    ),
  );

  describe("native goals", () => {
    const nativeThreadId = "goal-thread";
    const objective = "Ship the feature";
    const codexGoal = (status: string, tokensUsed: number) => ({
      threadId: nativeThreadId,
      objective,
      status,
      tokenBudget: null,
      tokensUsed,
      timeUsedSeconds: 3,
      createdAt: 1782622440,
      updatedAt: 1782622450,
    });
    const notification = (
      label: string,
      method: string,
      params: unknown,
    ): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label,
      frame: { method, params },
    });
    const request = (id: number, method: string, params: unknown, result: unknown) =>
      [
        { type: "expect_outbound", label: method, frame: { id, method, params } },
        { type: "emit_inbound", label: method, frame: { id, result } },
      ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>;
    const withReplayRequestId = (
      entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
      id: number,
    ) =>
      entries.map((entry) =>
        "frame" in entry && Predicate.isObject(entry.frame) && "id" in entry.frame
          ? { ...entry, frame: { ...entry.frame, id } }
          : entry,
      );
    const sessionStart = codexReplayPreamble({
      nativeThreadId,
      nativeTurnId: "unused",
      prompt: "unused",
    }).slice(0, 5);
    const goalTurnInput = (
      harness: {
        readonly threadId: ThreadId;
        readonly providerThread: OrchestrationV2ProviderThread;
      },
      text: string,
    ) =>
      DateTime.now.pipe(
        Effect.map((now) =>
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("goal-attempt"),
            text,
          }),
        ),
      );
    const providerGoals = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "provider_thread.updated" ? [event.providerThread.goal?.status ?? null] : [],
      );

    it("parses /goal like the Codex TUI", () => {
      assert.deepEqual(parseGoalCommand("/goal"), { type: "show" });
      assert.deepEqual(parseGoalCommand(" /goal Pause "), { type: "pause" });
      assert.deepEqual(parseGoalCommand("/goal resume"), { type: "resume" });
      assert.deepEqual(parseGoalCommand("/goal clear"), { type: "clear" });
      assert.deepEqual(parseGoalCommand("/goal fix the\nflaky tests"), {
        type: "set",
        objective: "fix the\nflaky tests",
      });
      assert.isNull(parseGoalCommand("/goals"));
      assert.isNull(parseGoalCommand("set a /goal"));
    });

    it.effect("keeps a /goal run open across the turns Codex continues on its own", () =>
      Effect.gen(function* () {
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-continuation",
          entries: [
            ...sessionStart,
            ...request(3, "thread/goal/get", { threadId: nativeThreadId }, { goal: null }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, objective, status: "paused" },
              { goal: codexGoal("paused", 0) },
            ),
            // The first goal turn carries this run's turn configuration.
            ...withReplayRequestId(
              codexReplayPreamble({
                nativeThreadId,
                nativeTurnId: "goal-turn-1",
                prompt: objective,
              }).slice(5),
              5,
            ),
            ...request(
              6,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: codexGoal("active", 0) },
            ),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-1",
              goal: codexGoal("active", 0),
            }),
            notification("first turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-1", status: "completed" }),
            }),
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
            }),
            notification("goal complete", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-2",
              goal: codexGoal("complete", 1200),
            }),
            notification("continuation done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "completed" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, `/goal ${objective}`));
        yield* harness.firstTerminal;

        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const providerTurnId = (nativeTurnId: string) =>
          idAllocator.derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId,
          });
        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.providerTurnId, event.status]),
          [[providerTurnId("goal-turn-2"), "completed"]],
        );
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running"
              ? [
                  [
                    event.providerTurn.id,
                    event.providerTurn.runAttemptId,
                    event.providerTurn.ordinal,
                  ],
                ]
              : [],
          ),
          [
            [providerTurnId("goal-turn-1"), RunAttemptId.make("goal-attempt"), 1],
            [providerTurnId("goal-turn-2"), RunAttemptId.make("goal-attempt"), 2],
          ],
        );
        assert.equal(providerGoals(harness.events).at(-1), "complete");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect.each([
      ["limit-resume:chat:run:1", "usageLimited", "usage_limited"],
      ["provider-retry:run:1", "blocked", "blocked"],
      ["signin-resume:chat:run:1", "blocked", "blocked"],
    ] as const)("%s takes up the goal its failure stopped", ([messageId, native, status]) =>
      Effect.gen(function* () {
        const prompt = "Continue where you left off.";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-after-failure",
          entries: [
            ...sessionStart,
            ...request(
              3,
              "thread/goal/get",
              { threadId: nativeThreadId },
              { goal: codexGoal(native, 900) },
            ),
            ...withReplayRequestId(
              codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn-1", prompt }).slice(5),
              4,
            ),
            ...request(
              5,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "active" },
              { goal: codexGoal("active", 900) },
            ),
            notification("turn after the failure done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-1", status: "completed" }),
            }),
            notification("the goal goes on", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "inProgress" }),
            }),
            notification("goal complete", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-2",
              goal: codexGoal("complete", 1200),
            }),
            notification("continuation done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-2", status: "completed" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const input = yield* goalTurnInput(harness, prompt);
        yield* harness.runtime.startTurn({
          ...input,
          providerThread: { ...input.providerThread, goal: { objective, status } },
          message: { ...input.message, messageId: MessageId.make(messageId) },
        });
        yield* harness.firstTerminal;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        assert.deepEqual(
          harness.terminalEvents().map((event) => [event.providerTurnId, event.status]),
          [
            [
              idAllocator.derive.providerTurn({
                driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                nativeTurnId: "goal-turn-2",
              }),
              "completed",
            ],
          ],
        );
        assert.equal(providerGoals(harness.events).at(-1), "complete");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect(
      "a stopped usage-limited goal does not carry on when Stop lands during carry_on goal lookup",
      () =>
        Effect.gen(function* () {
          const prompt = "Continue where you left off.";
          const goalGetStarted = yield* Deferred.make<void>();
          const releaseGoalGet = yield* Deferred.make<void>();
          const sentStatuses: Array<string> = [];
          const transcript = makeCodexReplayTranscript({
            scenario: "goal-carry-on-stopped-during-get",
            entries: [
              ...sessionStart,
              ...request(
                3,
                "thread/goal/get",
                { threadId: nativeThreadId },
                { goal: codexGoal("usageLimited", 900) },
              ),
              ...request(
                4,
                "thread/goal/set",
                { threadId: nativeThreadId, status: "paused" },
                { goal: codexGoal("paused", 900) },
              ),
            ],
          });
          const harness = yield* makeCodexReplayHarness(
            transcript,
            () => Effect.void,
            (method, params) =>
              Effect.gen(function* () {
                if (method === "thread/goal/get") {
                  yield* Deferred.succeed(goalGetStarted, undefined);
                  yield* Deferred.await(releaseGoalGet);
                }
                if (
                  method === "thread/goal/set" &&
                  typeof params === "object" &&
                  params !== null &&
                  "status" in params &&
                  typeof params.status === "string"
                ) {
                  sentStatuses.push(params.status);
                }
              }),
          );
          const input = yield* goalTurnInput(harness, prompt);
          const starting = yield* harness.runtime
            .startTurn({
              ...input,
              providerThread: {
                ...input.providerThread,
                goal: { objective, status: "usage_limited" },
              },
              message: { ...input.message, messageId: MessageId.make("limit-resume:chat:run:1") },
            })
            .pipe(Effect.exit, Effect.forkChild);
          yield* Deferred.await(goalGetStarted);
          yield* harness.runtime
            .interruptTurn({
              providerThread: {
                ...harness.providerThread,
                goal: { objective, status: "usage_limited" },
              },
              providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
                driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                nativeTurnId: "goal-turn-1",
              }),
            })
            .pipe(Effect.ignore);
          yield* Deferred.succeed(releaseGoalGet, undefined);
          yield* Fiber.join(starting);
          assert.notInclude(sentStatuses, "active", "a stopped goal is not started again");
          assert.include(sentStatuses, "paused", "Stop pauses a goal at its usage limit");
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
    );

    it.effect("settles /goal pause with a reply instead of a native turn", () =>
      Effect.gen(function* () {
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-pause",
          entries: [
            ...sessionStart,
            ...request(
              3,
              "thread/goal/get",
              { threadId: nativeThreadId },
              { goal: codexGoal("active", 10) },
            ),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(yield* goalTurnInput(harness, "/goal pause"));
        yield* harness.firstTerminal;

        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed"],
        );
        const turns = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn] : [],
        );
        assert.isTrue(turns.every((turn) => turn.nativeTurnRef === null));
        assert.include(
          harness.events.flatMap((event) =>
            event.type === "message.updated" && event.message.role === "assistant"
              ? [event.message.text]
              : [],
          ),
          "Goal paused. Send /goal resume to continue.",
        );
        assert.equal(providerGoals(harness.events).at(-1), "paused");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect.each([true, false])(
      "clears the goal a /goal replaces only once Codex took the new one: %s",
      (accepted) =>
        Effect.gen(function* () {
          const setPaused = {
            threadId: nativeThreadId,
            objective: "Ship something else",
            status: "paused",
          };
          const goalRequests: Array<string> = [];
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({
              scenario: `goal-replace-${accepted}`,
              entries: [
                ...sessionStart,
                ...request(
                  3,
                  "thread/goal/get",
                  { threadId: nativeThreadId },
                  { goal: codexGoal("active", 10) },
                ),
                {
                  type: "expect_outbound",
                  frame: { id: 4, method: "thread/goal/set", params: setPaused },
                },
                {
                  type: "emit_inbound",
                  frame: accepted
                    ? { id: 4, result: { goal: codexGoal("paused", 10) } }
                    : {
                        id: 4,
                        error: {
                          code: -32600,
                          message: "goal objective must be at most 4000 characters",
                        },
                      },
                },
                ...(accepted
                  ? [
                      ...request(
                        5,
                        "thread/goal/clear",
                        { threadId: nativeThreadId },
                        { cleared: true },
                      ),
                      ...request(6, "thread/goal/set", setPaused, {
                        goal: codexGoal("paused", 0),
                      }),
                    ]
                  : []),
              ],
            }),
            undefined,
            (method) =>
              Effect.sync(() => {
                if (method.startsWith("thread/goal/")) goalRequests.push(method.slice(12));
              }),
          );
          // The transcript ends before the goal's first turn; only the goal requests matter.
          yield* harness.runtime
            .startTurn(yield* goalTurnInput(harness, `/goal ${setPaused.objective}`))
            .pipe(Effect.exit);
          assert.deepEqual(
            goalRequests,
            accepted ? ["get", "set", "clear", "set"] : ["get", "set"],
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
          ),
        ),
    );

    it.effect("settles a run held for the next goal turn when Stop arrives in between", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-between-turns",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            // Notifications run in order, so seeing this one proves the turn settled.
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            notification("goal paused", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("paused", 10),
            }),
          ],
        });
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-hold-attempt"),
            text: prompt,
          }),
        );
        const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeTurnId: "goal-turn",
        });
        const turnStatuses = () =>
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.id === providerTurnId
              ? [event.providerTurn.status]
              : [],
          );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.goal?.tokensUsed === 11,
            ),
          "the completed turn to be held",
        );
        // The held turn keeps reading as running, so Stop still reaches the adapter.
        assert.deepEqual(turnStatuses(), ["running"]);
        assert.lengthOf(harness.terminalEvents(), 0);

        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId,
        });
        yield* harness.firstTerminal;

        assert.notInclude(requests, "turn/interrupt");
        assert.deepEqual(turnStatuses(), ["running", "completed"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect("moves a Stop that names an earlier goal turn to the turn Codex continued with", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-after-continuation",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn-a", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-a",
              goal: codexGoal("active", 10),
            }),
            notification("first turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-a", status: "completed" }),
            }),
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "inProgress" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-b",
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
            ...request(
              5,
              "turn/interrupt",
              { threadId: nativeThreadId, turnId: "goal-turn-b" },
              {},
            ),
            notification("continuation interrupted", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "interrupted" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-successor-attempt"),
            text: prompt,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.goal?.tokensUsed === 11,
            ),
          "the continuation to be adopted",
        );
        // The projection may still name the first turn when Stop is dispatched.
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn-a",
          }),
          requestRuntimeRestart: true,
        });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect("stops a held goal run's background command when Stop arrives between turns", () =>
      Effect.gen(function* () {
        const prompt = "Start the server";
        const command = "node server.js";
        const commandItem = (status: "inProgress" | "completed") => ({
          type: "commandExecution",
          id: "goal-bg-command",
          command,
          cwd: "/workspace",
          processId: "4242",
          source: "unifiedExecStartup",
          status,
          commandActions: [{ type: "unknown", command }],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-held-background",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("command started", "item/started", {
              item: commandItem("inProgress"),
              threadId: nativeThreadId,
              turnId: "goal-turn",
              startedAtMs: 1782622440500,
            }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
            ...request(
              5,
              "thread/backgroundTerminals/terminate",
              { threadId: nativeThreadId, processId: "4242" },
              { terminated: true },
            ),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-held-background-attempt"),
            text: prompt,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.goal?.tokensUsed === 11,
            ),
          "the completed turn to be held",
        );
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn",
          }),
          requestRuntimeRestart: true,
        });
        yield* harness.firstTerminal;
        // The settled-turn path terminates the process (the replay expects that
        // request) before it marks the command interrupted.
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.status === "interrupted",
            ),
          "the background command to be interrupted",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect("moves Stop to a continuation Codex starts while the goal pause is in flight", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-races-continuation",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn-a", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-a",
              goal: codexGoal("active", 10),
            }),
            {
              type: "expect_outbound",
              label: "thread/goal/set",
              frame: {
                id: 4,
                method: "thread/goal/set",
                params: { threadId: nativeThreadId, status: "paused" },
              },
            },
            notification("first turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-a", status: "completed" }),
            }),
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "inProgress" }),
            }),
            {
              type: "emit_inbound",
              label: "thread/goal/set",
              frame: { id: 4, result: { goal: codexGoal("paused", 11) } },
            },
            ...request(
              5,
              "turn/interrupt",
              { threadId: nativeThreadId, turnId: "goal-turn-b" },
              {},
            ),
            notification("continuation interrupted", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "interrupted" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-stop-race-attempt"),
            text: prompt,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.goal?.status === "active",
            ),
          "the goal to be active",
        );
        // Stop names the first turn while it still runs.
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn-a",
          }),
          requestRuntimeRestart: true,
        });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect("stops a subagent an earlier goal turn left running when Stop settles the run", () =>
      Effect.gen(function* () {
        const prompt = "Delegate the audit";
        const childThreadId = "goal-child-thread";
        const childTurnId = "goal-child-turn";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-held-subagent",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("subagent started", "item/completed", {
              item: {
                type: "subAgentActivity",
                id: "goal-subagent-call",
                kind: "started",
                agentThreadId: childThreadId,
                agentPath: "/root/audit",
              },
              threadId: nativeThreadId,
              turnId: "goal-turn",
              completedAtMs: 1782622441000,
            }),
            notification("child turn", "turn/started", {
              threadId: childThreadId,
              turn: makeCodexReplayTurn({ id: childTurnId, status: "inProgress" }),
            }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "completed" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: null,
              goal: codexGoal("active", 11),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 11) },
            ),
            ...request(5, "turn/interrupt", { threadId: childThreadId, turnId: childTurnId }, {}),
            notification("child interrupted", "turn/completed", {
              threadId: childThreadId,
              turn: makeCodexReplayTurn({ id: childTurnId, status: "interrupted" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-held-subagent-attempt"),
            text: prompt,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.goal?.tokensUsed === 11,
            ),
          "the completed turn to be held",
        );
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn",
          }),
          requestRuntimeRestart: true,
        });
        yield* harness.firstTerminal;
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === childTurnId &&
                event.providerTurn.status === "interrupted",
            ),
          "the subagent turn to be interrupted",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect("stops a subagent still working after its turn replied", () =>
      Effect.gen(function* () {
        const prompt = "Start an audit and reply";
        const childThreadId = "outliving-child-thread";
        const childTurnId = "outliving-child-turn";
        const transcript = makeCodexReplayTranscript({
          scenario: "stop-outliving-subagent",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "replied-turn", prompt }),
            notification("subagent started", "item/completed", {
              item: {
                type: "subAgentActivity",
                id: "outliving-subagent-call",
                kind: "started",
                agentThreadId: childThreadId,
                agentPath: "/root/audit",
              },
              threadId: nativeThreadId,
              turnId: "replied-turn",
              completedAtMs: 1782622441000,
            }),
            notification("child turn", "turn/started", {
              threadId: childThreadId,
              turn: makeCodexReplayTurn({ id: childTurnId, status: "inProgress" }),
            }),
            notification("turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "replied-turn", status: "completed" }),
            }),
            ...request(4, "turn/interrupt", { threadId: childThreadId, turnId: childTurnId }, {}),
            notification("child interrupted", "turn/completed", {
              threadId: childThreadId,
              turn: makeCodexReplayTurn({ id: childTurnId, status: "interrupted" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("outliving-subagent-attempt"),
            text: prompt,
          }),
        );
        yield* harness.firstTerminal;
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "replied-turn",
          }),
          requestRuntimeRestart: true,
        });
        assert.isTrue(
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === childTurnId &&
              event.providerTurn.status === "interrupted",
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect("stops an earlier goal turn's subagent when the run settles during the pause", () =>
      Effect.gen(function* () {
        const prompt = "Delegate the audit";
        const childThreadId = "goal-race-child-thread";
        const childTurnId = "goal-race-child-turn";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop-run-settles-during-pause",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn-a", prompt }),
            notification("subagent started", "item/completed", {
              item: {
                type: "subAgentActivity",
                id: "goal-race-subagent-call",
                kind: "started",
                agentThreadId: childThreadId,
                agentPath: "/root/audit",
              },
              threadId: nativeThreadId,
              turnId: "goal-turn-a",
              completedAtMs: 1782622441000,
            }),
            notification("child turn", "turn/started", {
              threadId: childThreadId,
              turn: makeCodexReplayTurn({ id: childTurnId, status: "inProgress" }),
            }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-a",
              goal: codexGoal("active", 10),
            }),
            notification("first turn done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-a", status: "completed" }),
            }),
            notification("continuation", "turn/started", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "inProgress" }),
            }),
            notification("goal accounted", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-b",
              goal: codexGoal("active", 11),
            }),
            {
              type: "expect_outbound",
              label: "thread/goal/set",
              frame: {
                id: 4,
                method: "thread/goal/set",
                params: { threadId: nativeThreadId, status: "paused" },
              },
            },
            notification("goal paused", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn-b",
              goal: codexGoal("paused", 11),
            }),
            notification("continuation done", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn-b", status: "completed" }),
            }),
            {
              type: "emit_inbound",
              label: "thread/goal/set",
              frame: { id: 4, result: { goal: codexGoal("paused", 11) } },
            },
            ...request(5, "turn/interrupt", { threadId: childThreadId, turnId: childTurnId }, {}),
            notification("child interrupted", "turn/completed", {
              threadId: childThreadId,
              turn: makeCodexReplayTurn({ id: childTurnId, status: "interrupted" }),
            }),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-settles-during-pause-attempt"),
            text: prompt,
          }),
        );
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.goal?.tokensUsed === 11,
            ),
          "the continuation to be adopted",
        );
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn-b",
          }),
          requestRuntimeRestart: true,
        });
        yield* awaitUntil(
          () =>
            harness.events.some(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.nativeTurnRef?.nativeId === childTurnId &&
                event.providerTurn.status === "interrupted",
            ),
          "the subagent turn to be interrupted",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect("continues Stop when the initial goal pause never answers", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const pauseRequested = yield* Deferred.make<void>();
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "goal-stop-pause-timeout",
            entries: [
              ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
              notification("goal active", "thread/goal/updated", {
                threadId: nativeThreadId,
                turnId: "goal-turn",
                goal: codexGoal("active", 10),
              }),
              ...request(
                4,
                "turn/interrupt",
                { threadId: nativeThreadId, turnId: "goal-turn" },
                {},
              ),
              notification("interrupted", "turn/completed", {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: "goal-turn", status: "interrupted" }),
              }),
            ],
          }),
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }).pipe(
              Effect.andThen(
                method === "thread/goal/set"
                  ? Deferred.succeed(pauseRequested, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-pause-timeout"),
            text: prompt,
          }),
        );
        yield* awaitUntil(
          () => providerGoals(harness.events).includes("active"),
          "the active goal",
        );
        const stopping = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
              driver: CodexAdapterV2.CODEX_DRIVER_KIND,
              nativeTurnId: "goal-turn",
            }),
          })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(pauseRequested);
        // The pause and interrupt settlement each have a ten-second deadline.
        yield* TestClock.adjust("20 seconds");
        assert.isDefined(stopping.pollUnsafe(), "goal pause must not hold Stop open");
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(stopping)));
        yield* harness.firstTerminal;
        assert.deepEqual(requests.slice(-2), ["thread/goal/set", "turn/interrupt"]);
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );

    it.effect("pauses an active goal before Stop interrupts its turn", () =>
      Effect.gen(function* () {
        const prompt = "Keep going";
        const transcript = makeCodexReplayTranscript({
          scenario: "goal-stop",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId: "goal-turn", prompt }),
            notification("goal active", "thread/goal/updated", {
              threadId: nativeThreadId,
              turnId: "goal-turn",
              goal: codexGoal("active", 10),
            }),
            ...request(
              4,
              "thread/goal/set",
              { threadId: nativeThreadId, status: "paused" },
              { goal: codexGoal("paused", 10) },
            ),
            ...request(5, "turn/interrupt", { threadId: nativeThreadId, turnId: "goal-turn" }, {}),
            notification("interrupted", "turn/completed", {
              threadId: nativeThreadId,
              turn: makeCodexReplayTurn({ id: "goal-turn", status: "interrupted" }),
            }),
          ],
        });
        const requests: Array<string> = [];
        const harness = yield* makeCodexReplayHarness(
          transcript,
          () => Effect.void,
          (method) =>
            Effect.sync(() => {
              requests.push(method);
            }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("goal-stop-attempt"),
            text: prompt,
          }),
        );
        yield* awaitUntil(
          () => providerGoals(harness.events).includes("active"),
          "the active goal to reach the provider thread",
        );
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterV2.CODEX_DRIVER_KIND,
            nativeTurnId: "goal-turn",
          }),
        });
        yield* harness.firstTerminal;

        assert.deepEqual(requests.slice(-2), ["thread/goal/set", "turn/interrupt"]);
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["interrupted"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );
  });

  describe("Codex multi-file patches", () => {
    const nativeThreadId = "file-approval-thread";
    const nativeTurnId = "file-approval-turn";
    const prompt = "Edit the files.";
    type FileUpdateChange = CodexSchema.V2ItemStartedNotification__FileUpdateChange;
    const addA: FileUpdateChange = { path: "/w/a.ts", kind: { type: "add" }, diff: "export {};" };
    const renameC: FileUpdateChange = {
      path: "/w/c.ts",
      kind: { type: "update", move_path: "/w/d.ts" },
      diff: "@@ -1 +1 @@\n-one\n+two\n\n\nMoved to: /w/d.ts",
    };

    const deleteE: FileUpdateChange = { path: "/w/e.ts", kind: { type: "delete" }, diff: "gone\n" };

    const fileChange = (
      phase: "started" | "completed",
      turnId: string,
      itemId: string,
      changes: ReadonlyArray<FileUpdateChange>,
    ): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label: `${phase} ${itemId}`,
      frame: {
        method: `item/${phase}`,
        params: {
          threadId: nativeThreadId,
          turnId,
          ...(phase === "started" ? { startedAtMs: 1 } : { completedAtMs: 3 }),
          item: {
            type: "fileChange",
            id: itemId,
            status: phase === "started" ? "inProgress" : "completed",
            changes,
          },
        },
      },
    });

    const turnCompleted = (turnId: string): CodexReplay.CodexAppServerReplayEntry => ({
      type: "emit_inbound",
      label: `complete ${turnId}`,
      frame: {
        method: "turn/completed",
        params: {
          threadId: nativeThreadId,
          turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
        },
      },
    });

    const startPatchTurn = (
      scenario: string,
      entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
    ) =>
      Effect.gen(function* () {
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt }), ...entries],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`${scenario}-attempt`),
            text: prompt,
          }),
        );
        return { harness };
      });

    it.effect("keeps every path of a completed multi-file patch", () =>
      Effect.gen(function* () {
        const { harness } = yield* startPatchTurn("file-change-multi-path", [
          fileChange("started", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          fileChange("completed", nativeTurnId, "patch-a", [renameC, deleteE, addA]),
          turnCompleted(nativeTurnId),
        ]);
        yield* harness.firstTerminal;

        const fileChanges = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "file_change"
            ? [event.turnItem]
            : [],
        );
        assert.lengthOf(fileChanges, 1);
        assert.equal(fileChanges[0]?.fileName, "/w/c.ts");
        assert.deepEqual(fileChanges[0]?.changes, [
          { operation: "update", path: "/w/d.ts", oldPath: "/w/c.ts" },
          { operation: "delete", path: "/w/e.ts" },
          { operation: "add", path: "/w/a.ts" },
        ]);
        // Readers split a patch at its Git headers, so every file needs its own.
        assert.equal(
          fileChanges[0]?.diffStr,
          [
            'diff --git "a//w/c.ts" "b//w/d.ts"',
            '--- "a//w/c.ts"',
            '+++ "b//w/d.ts"',
            "@@ -1 +1 @@",
            "-one",
            "+two",
            'diff --git "a//w/e.ts" "b//w/e.ts"',
            '--- "a//w/e.ts"',
            "+++ /dev/null",
            "@@ -1,1 +0,0 @@",
            "-gone",
            'diff --git "a//w/a.ts" "b//w/a.ts"',
            "--- /dev/null",
            '+++ "b//w/a.ts"',
            "@@ -0,0 +1,1 @@",
            "+export {};",
            "\\ No newline at end of file",
            "",
          ].join("\n"),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    );
  });
});
