import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { InteractionUpdate } from "@cursor/sdk";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { CursorSettings } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  cursorMcpServers,
  cursorRuntimeAgentPolicy,
  cursorSdkModelSelection,
  makeCursorAgentOptions,
  makeCursorAdapterV2,
  nestedToolCallFromEnvelope,
} from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";

const decodeCursorSettings = Schema.decodeEffect(CursorSettings);

describe("CursorAdapterV2", () => {
  it.effect.each([
    { status: "finished", model: undefined, lateModel: undefined, isSubagent: false },
    { status: "finished", model: undefined, lateModel: undefined, isSubagent: true },
    { status: "cancelled", model: "claude-opus-4-6", lateModel: undefined, isSubagent: false },
    { status: "error", model: "custom-fable", lateModel: undefined, isSubagent: false },
    { status: "finished", model: undefined, lateModel: "gpt-6-sol", isSubagent: false },
    { status: "finished", model: "gpt-6-sol", lateModel: null, isSubagent: false },
  ] as const)(
    "projects Cursor tasks: $status, late model $lateModel, subagent $isSubagent",
    ({ status, model, lateModel, isSubagent }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-v2-lifecycle-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-lifecycle-thread");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("cursor-lifecycle-environment"),
          threadId,
          providerSessionId: "cursor-lifecycle-session",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer synthetic-cursor-token",
          browserToolsAvailable: true,
        });
        let sentWithMcpOverride = true;
        let sentPrompt = "";
        const finish = yield* Deferred.make<void>();
        const steered: string[] = [];
        const outcome = status === "finished" ? "complete_delivered" : "revert_to_followup";
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          settings: yield* decodeCursorSettings({}),
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "native-cursor-lifecycle",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: (input) =>
                  Effect.gen(function* () {
                    sentWithMcpOverride = Object.hasOwn(input.options ?? {}, "mcpServers");
                    if (typeof input.message !== "string") {
                      return yield* Effect.die("Expected a text-only Cursor prompt");
                    }
                    sentPrompt = input.message;
                    // Recorded Cursor task calls (see fixtures/subagent) stream a
                    // partial-tool-call before tool-call-started with the same args.
                    // The run then ends without tool-call-completed, which a live
                    // run cannot produce on demand.
                    const taskToolCall = {
                      type: "task" as const,
                      args: {
                        description: "Review",
                        prompt: "Review the code.",
                        subagentType: { kind: "unspecified" },
                        ...(model === undefined ? {} : { model }),
                        agentId: "cursor-task-agent",
                        mode: "unspecified" as const,
                      },
                    };
                    const updates =
                      lateModel !== undefined
                        ? (["tool-call-started", "tool-call-completed"] as const)
                        : (["partial-tool-call", "tool-call-started"] as const);
                    for (const type of updates) {
                      yield* input.onDelta!({
                        type,
                        modelCallId: "model-call",
                        callId: "task-call",
                        toolCall: {
                          ...taskToolCall,
                          args: {
                            ...taskToolCall.args,
                            ...(type === "tool-call-completed"
                              ? { model: lateModel ?? undefined }
                              : {}),
                          },
                        },
                      }).pipe(Effect.orDie);
                    }
                    return {
                      agentId: "native-cursor-lifecycle",
                      runId: "native-cursor-run",
                      steer: (text) =>
                        Effect.sync(() => {
                          steered.push(text);
                          return outcome;
                        }),
                      wait: Deferred.await(finish).pipe(
                        Effect.as({
                          id: "native-cursor-run",
                          requestId: "native-request",
                          status,
                          ...(status === "error"
                            ? {
                                error: {
                                  message: "HTTP 429: Resource exhausted.",
                                  code: "RESOURCE_EXHAUSTED",
                                },
                              }
                            : {}),
                          model: { id: "composer-2.5" },
                          durationMs: 1,
                        }),
                      ),
                      cancel: Effect.die("Steering must never cancel the run"),
                    };
                  }),
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-lifecycle-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          runId: RunId.make("cursor-lifecycle-run"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("cursor-lifecycle-attempt"),
          rootNodeId: NodeId.make("cursor-lifecycle-root"),
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-lifecycle-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor lifecycle",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: {
              parentThreadId: null,
              relationshipToParent: isSubagent ? "subagent" : null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          message: {
            messageId: MessageId.make("cursor-lifecycle-message"),
            createdBy: "user",
            creationSource: "web",
            text: "Review the code.",
            attachments: [],
          },
        });
        const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: runtime.driver,
          nativeTurnId: "native-cursor-run",
        });
        const result = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make("cursor-lifecycle-run"),
            providerThread,
            providerTurnId,
            message: {
              messageId: MessageId.make("steer"),
              text: "Focus on the parser",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          })
          .pipe(Effect.exit);
        assert.deepEqual(steered, ["Focus on the parser"]);
        assert.equal(result._tag, outcome === "complete_delivered" ? "Success" : "Failure");
        const collecting = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Deferred.succeed(finish, undefined);
        const events = yield* Fiber.join(collecting);
        if (status === "error") {
          const terminal = events.find((event) => event.type === "turn.terminal");
          assert.equal(terminal?.failure?.class, "usage_limit");
          assert.equal(terminal?.failure?.message, "HTTP 429: Resource exhausted.");
        }
        // Keep injected MCP at agent creation so sends preserve Cursor's ambient servers.
        assert.isFalse(sentWithMcpOverride);
        assert.include(
          sentPrompt,
          isSubagent ? "You are a subagent" : "The user picked your model to lead",
        );
        if (isSubagent) assert.notInclude(sentPrompt, "The user picked your model to lead");
        const rows = events.filter((event) => event.type === "subagent.updated");
        assert.equal(rows[0]?.subagent.status, "running");
        assert.equal(rows[0]?.subagent.model, model ?? null);
        assert.equal(rows.at(-1)?.subagent.model, lateModel ?? model ?? null);
        assert.equal(
          rows.at(-1)?.subagent.status,
          lateModel !== undefined
            ? "completed"
            : status === "finished"
              ? "idle"
              : status === "cancelled"
                ? "cancelled"
                : "failed",
        );
        assert.isNotNull(rows.at(-1)?.subagent.completedAt);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect("fails standalone SDK transport diagnostics and sends compaction as /compress", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-errors-" });
      const sentMessages: Array<string> = [];
      let sendCalls = 0;
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-transport-error-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        settings: yield* decodeCursorSettings({}),
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-error",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.sync(() => {
                  sendCalls += 1;
                  sentMessages.push(
                    typeof input.message === "string" ? input.message : input.message.text,
                  );
                  const runId = `native-cursor-run-${sendCalls}`;
                  return {
                    agentId: "native-cursor-error",
                    runId,
                    wait:
                      sendCalls === 6
                        ? Effect.fail(
                            new CursorAgentSdk.CursorAgentSdkRunnerError({
                              method: "run.wait",
                              cause: Object.assign(new Error("Invalid API key"), {
                                name: "AuthenticationError",
                                code: "unauthenticated",
                              }),
                            }),
                          )
                        : Effect.succeed({
                            id: runId,
                            requestId: `native-request-${sendCalls}`,
                            status: sendCalls === 5 ? ("error" as const) : ("finished" as const),
                            model: { id: "composer-2.5" },
                            durationMs: 1,
                            ...(sendCalls === 1
                              ? { result: "Error: RetriableError: WritableIterable is closed" }
                              : {}),
                            ...(sendCalls === 5
                              ? {
                                  error: {
                                    code: "PRO_USER_USAGE_LIMIT",
                                    message: "Get Cursor Ultra for more Agent usage.",
                                  },
                                }
                              : {}),
                          }),
                    cancel: Effect.void,
                  };
                }),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-error-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const appThread = {
        id: threadId,
        projectId: ProjectId.make("cursor-error-project"),
        createdBy: "user" as const,
        creationSource: "web" as const,
        title: "Cursor transport failure",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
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
      };
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-error-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-error-attempt"),
        rootNodeId: NodeId.make("cursor-error-root"),
        appThread,
        message: {
          messageId: MessageId.make("cursor-error-message"),
          createdBy: "user",
          creationSource: "web",
          text: "continue",
          attachments: [],
        },
      });
      const first = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(first));
      if (Option.isSome(first)) {
        assert.equal(first.value.status, "failed");
        assert.equal(first.value.failure?.class, "transport_error");
      }

      assert.isDefined(runtime.compactThread);
      yield* runtime.compactThread!({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-compact-run"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("cursor-compact-attempt"),
        rootNodeId: NodeId.make("cursor-compact-root"),
        appThread,
        message: {
          messageId: MessageId.make("cursor-compact-message"),
          createdBy: "user",
          creationSource: "web",
          text: "ignored by compactThread",
          attachments: [],
        },
      });
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal(sentMessages[1], "/compress");
      assert.include(sentMessages[0]!, "<runtime_info>");
      for (const ordinal of [3, 4, 5, 6]) {
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          appThread,
          runId: RunId.make(`cursor-repeat-${ordinal}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`cursor-repeat-${ordinal}`),
          rootNodeId: NodeId.make(`cursor-repeat-${ordinal}`),
          message: {
            messageId: MessageId.make(`cursor-repeat-${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text: "Continue.",
            attachments: [],
          },
        });
        const ended = yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        // Cursor names a used-up plan only in its code; the account must count as used up.
        if (ordinal === 5) assert.equal(Option.getOrThrow(ended).failure?.class, "usage_limit");
        if (ordinal === 6)
          assert.include(Option.getOrThrow(ended).failure, {
            class: "authentication_error",
            message: "Invalid API key",
          });
      }
      assert.include(sentMessages[2]!, "<runtime_info>");
      assert.equal(sentMessages[3], "Continue.");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("projects Cursor directory trees and lint diagnostics as file search results", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-search-" });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-search-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const emptyLsNode = {
        childrenDirs: [],
        childrenFiles: [],
        childrenWereProcessed: true,
        fullSubtreeExtensionCounts: {},
        numFiles: 0,
      };
      const updates: ReadonlyArray<InteractionUpdate> = [
        ...(["tool-call-started", "tool-call-completed"] as const).map((type) => ({
          type,
          modelCallId: "native-model-call",
          callId: "mcp-weather",
          toolCall: {
            type: "mcp" as const,
            args: {
              providerIdentifier: "weather",
              toolName: "get_weather",
              args: { city: "Berlin" },
            },
            ...(type === "tool-call-completed"
              ? { result: { status: "success" as const, value: { content: [], isError: false } } }
              : {}),
          },
        })),
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "read-file",
          toolCall: {
            type: "read",
            args: { path: "src/env.ts" },
            result: {
              status: "success",
              value: { fileSize: 12, content: "---\nfile body", totalLines: 2 },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "ls-nested",
          toolCall: {
            type: "ls",
            args: { path: workspace },
            result: {
              status: "success",
              value: {
                directoryTreeRoot: {
                  ...emptyLsNode,
                  absPath: workspace,
                  childrenFiles: [{ name: "README.md" }],
                  childrenDirs: [
                    {
                      ...emptyLsNode,
                      absPath: path.join(workspace, "src"),
                      childrenFiles: [{ name: "index.ts" }],
                      childrenDirs: [
                        {
                          ...emptyLsNode,
                          absPath: path.join(workspace, "src", "nested"),
                          childrenFiles: [{ name: "util.ts" }],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "ls-empty",
          toolCall: {
            type: "ls",
            args: { path: path.join(workspace, "empty") },
            result: {
              status: "success",
              value: {
                directoryTreeRoot: { ...emptyLsNode, absPath: path.join(workspace, "empty") },
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "ls-failed",
          toolCall: {
            type: "ls",
            args: { path: path.join(workspace, "missing") },
            result: { status: "error", error: "ENOENT" },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "grep-failed",
          toolCall: {
            type: "grep",
            args: { pattern: "TODO", path: "src" },
            result: { status: "error", error: "search failed" },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "glob-failed",
          toolCall: {
            type: "glob",
            args: { globPattern: "*.ts" },
            result: { status: "error", error: "search failed" },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "lints",
          toolCall: {
            type: "readLints",
            args: { paths: ["src/a.ts", "src/b.ts"] },
            result: {
              status: "success",
              value: {
                totalFiles: 2,
                totalDiagnostics: 3,
                fileDiagnostics: [
                  {
                    path: "src/a.ts",
                    diagnosticsCount: 2,
                    diagnostics: [
                      {
                        message: "Unused variable",
                        code: "TS6133",
                        source: "ts",
                        severity: "warning",
                        range: { start: { line: 0, character: 4 } },
                      },
                      {
                        message: "Cannot find name",
                        code: "TS2304",
                        source: "ts",
                        severity: "error",
                        range: { start: { line: 11 } },
                      },
                    ],
                  },
                  {
                    path: "src/b.ts",
                    diagnosticsCount: 1,
                    diagnostics: [
                      {
                        message: "File-level diagnostic",
                        code: "TS0",
                        source: "ts",
                        severity: "information",
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "lints-empty",
          toolCall: {
            type: "readLints",
            args: { paths: ["src/clean.ts"] },
            result: {
              status: "success",
              value: {
                totalFiles: 1,
                totalDiagnostics: 0,
                fileDiagnostics: [{ path: "src/clean.ts", diagnosticsCount: 0, diagnostics: [] }],
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "lints-failed",
          toolCall: {
            type: "readLints",
            args: { paths: ["src/a.ts"] },
            result: { status: "error", error: { errorMessage: "lint failed" } },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "lints-odd",
          toolCall: {
            type: "readLints",
            args: { paths: ["b.ts"] },
            result: { status: "error", error: { message: "failed", code: 7 } },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "shell-timeout",
          toolCall: {
            type: "shell",
            args: { command: "sleep 9" },
            result: {
              status: "error",
              error: {
                message: "Command timed out",
                command: "sleep 9",
                workingDirectory: "/repo",
              },
            },
          },
        },
      ];
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        settings: yield* decodeCursorSettings({}),
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-search",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.gen(function* () {
                  for (const update of updates) {
                    if (input.onDelta !== undefined) {
                      yield* input.onDelta(update).pipe(Effect.orDie);
                    }
                  }
                  return {
                    agentId: "native-cursor-search",
                    runId: "native-cursor-run",
                    wait: Effect.succeed({
                      id: "native-cursor-run",
                      requestId: "native-request",
                      status: "finished" as const,
                      model: { id: "composer-2.5" },
                      durationMs: 1,
                    }),
                    cancel: Effect.void,
                  };
                }),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-search-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-search-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-search-attempt"),
        rootNodeId: NodeId.make("cursor-search-root"),
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-search-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Cursor search results",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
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
        message: {
          messageId: MessageId.make("cursor-search-message"),
          createdBy: "user",
          creationSource: "web",
          text: "inspect the workspace",
          attachments: [],
        },
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const mcpItems = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.toolName === "mcp__weather__get_weather"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        mcpItems.map((item) => item.status),
        ["running", "completed"],
      );
      for (const item of mcpItems) {
        assert.equal(item.title, "get weather");
        assert.deepEqual(item.toolSource, {
          key: "mcp:weather",
          name: "weather",
          kind: "integration",
        });
        assert.deepEqual(item.input, {
          providerIdentifier: "weather",
          toolName: "get_weather",
          args: { city: "Berlin" },
        });
      }
      const fileSearchItems = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "file_search" &&
        event.turnItem.status !== "running"
          ? [event.turnItem]
          : [],
      );
      const readItems = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.toolName === "Read" &&
        event.turnItem.status === "completed"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        readItems.map((item) => ({ title: item.title, input: item.input })),
        [{ title: "Read src/env.ts", input: { path: "src/env.ts" } }],
      );
      assert.deepEqual(
        fileSearchItems.map((item) => ({
          pattern: item.pattern,
          status: item.status,
          results: item.results,
        })),
        [
          {
            pattern: workspace,
            status: "completed",
            results: [
              { fileName: path.join(workspace, "README.md") },
              { fileName: path.join(workspace, "src", "index.ts") },
              { fileName: path.join(workspace, "src", "nested", "util.ts") },
            ],
          },
          {
            pattern: path.join(workspace, "empty"),
            status: "completed",
            results: undefined,
          },
          {
            pattern: path.join(workspace, "missing"),
            status: "failed",
            results: [{ fileName: path.join(workspace, "missing"), preview: "ENOENT" }],
          },
          {
            pattern: "TODO",
            status: "failed",
            results: [{ fileName: "src", preview: "search failed" }],
          },
          {
            pattern: "*.ts",
            status: "failed",
            results: [{ fileName: ".", preview: "search failed" }],
          },
          {
            pattern: "src/a.ts, src/b.ts",
            status: "completed",
            results: [
              { fileName: "src/a.ts", line: 1, column: 5, preview: "Unused variable" },
              { fileName: "src/a.ts", line: 12, preview: "Cannot find name" },
              { fileName: "src/b.ts", preview: "File-level diagnostic" },
            ],
          },
          {
            pattern: "src/clean.ts",
            status: "completed",
            results: undefined,
          },
          {
            pattern: "src/a.ts",
            status: "failed",
            results: [{ fileName: "src/a.ts", preview: "lint failed" }],
          },
          {
            pattern: "b.ts",
            status: "failed",
            results: [
              {
                fileName: "b.ts",
                preview: JSON.stringify({ message: "failed", code: 7 }, null, 2),
              },
            ],
          },
        ],
      );
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "failed"
            ? [event.turnItem.output]
            : [],
        ),
        ["Command timed out"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it("maps Cursor auto and model parameters to SDK selections", () => {
    assert.deepEqual(
      cursorSdkModelSelection({
        instanceId: ProviderInstanceId.make("cursor"),
        model: "auto",
        options: [
          { id: "thinking", value: "high" },
          { id: "contextWindow", value: "1m" },
          { id: "fastMode", value: true },
        ],
      }),
      {
        id: "default",
        params: [
          { id: "thinking", value: "high" },
          { id: "context", value: "1m" },
          { id: "fast", value: "true" },
        ],
      },
    );
  });

  it("maps runtime modes to the SDK sandbox and auto-review controls", () => {
    const base = {
      interactionMode: "default" as const,
      cwd: "/tmp/cursor-adapter",
    };
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "full-access",
      }),
      {
        autoReview: false,
        sandboxEnabled: false,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "auto-accept-edits",
      }),
      {
        autoReview: false,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "auto",
      }),
      {
        autoReview: true,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "approval-required",
      }),
      {
        autoReview: true,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "full-access",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      }),
      {
        autoReview: false,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "approval-required",
        approvalPolicy: "never",
        sandboxPolicy: { type: "dangerFullAccess" },
      }),
      {
        autoReview: false,
        sandboxEnabled: false,
      },
    );
  });

  it("loads the user's Cursor settings layers in every runtime mode", () => {
    // The SDK loads no rules, skills, hooks, or MCP config from disk unless
    // settingSources names them, so an omitted list silently drops AGENTS.md.
    for (const runtimeMode of ["full-access", "auto-accept-edits", "approval-required"] as const) {
      const options = makeCursorAgentOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "composer-2.5",
        },
        runtimePolicy: { runtimeMode, interactionMode: "default", cwd: "/workspace" },
        threadId: ThreadId.make("thread-cursor-setting-sources"),
        mcpSession: undefined,
      });
      assert.deepEqual(options.local?.settingSources, [
        "project",
        "user",
        "team",
        "mdm",
        "plugins",
      ]);
    }
  });

  it("injects thread-scoped MCP credentials without logging them", () => {
    const threadId = ThreadId.make("thread-cursor-mcp");
    const mcpSession = {
      environmentId: EnvironmentId.make("environment-cursor-mcp"),
      threadId,
      providerSessionId: "mcp-session-cursor",
      providerInstanceId: ProviderInstanceId.make("cursor"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-cursor-mcp-token",
      browserToolsAvailable: true,
      tools: {
        servers: [
          {
            name: "reports",
            transport: {
              type: "http" as const,
              url: "https://reports.invalid/mcp",
              headers: [],
              oauth: {
                clientId: "public-client",
                clientSecret: { value: "fixture-secret", sensitive: true },
              },
            },
          },
        ],
        disabledSkills: [],
        fingerprint: "fixture",
      },
    };

    assert.deepEqual(cursorMcpServers(mcpSession), {
      reports: {
        type: "http",
        url: "https://reports.invalid/mcp",
        headers: {},
        auth: { CLIENT_ID: "public-client", CLIENT_SECRET: "fixture-secret" },
      },
      "t3-code": {
        type: "http",
        url: "http://127.0.0.1:43123/mcp",
        headers: {
          Authorization: "Bearer secret-cursor-mcp-token",
        },
      },
    });

    const options = makeCursorAgentOptions({
      apiKey: "secret-cursor-api-key",
      modelSelection: {
        instanceId: ProviderInstanceId.make("cursor"),
        model: "composer-2.5",
      },
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
      },
      threadId,
      mcpSession,
    });
    assert.deepEqual(options.mcpServers, cursorMcpServers(mcpSession));

    const logged = JSON.stringify(CursorAgentSdk.loggedCursorAgentOptions(options));
    assert.notInclude(logged, "secret-cursor-api-key");
    assert.notInclude(logged, "secret-cursor-mcp-token");
  });

  it("recognizes direct and SDK-wrapped abort failures as cancellation", () => {
    assert.isTrue(CursorAgentSdk.isCursorCancellationError({ name: "AbortError" }));
    assert.isTrue(
      CursorAgentSdk.isCursorCancellationError({
        name: "ConnectError",
        cause: {
          name: "ConnectError",
          cause: { name: "AbortError" },
        },
      }),
    );
    assert.isFalse(CursorAgentSdk.isCursorCancellationError(new Error("request failed")));
    assert.isFalse(CursorAgentSdk.isCursorCancellationError(null));
  });

  it("preserves failed nested read calls when Cursor omits their path", () => {
    assert.deepEqual(
      nestedToolCallFromEnvelope({
        toolCallId: "tool:failed-read",
        readToolCall: {
          args: {},
          result: { error: "File path was not provided." },
        },
      }),
      {
        callId: "tool:failed-read",
        toolCall: {
          type: "read",
          args: { path: "<unknown path>" },
          result: {
            status: "error",
            error: "File path was not provided.",
          },
        },
      },
    );
  });

  /** The events of one turn in which Cursor sends these updates and then finishes. */
  const eventsOfTurn = Effect.fn("eventsOfTurn")(function* (
    updates: ReadonlyArray<InteractionUpdate>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-steps-" });
    const instanceId = ProviderInstanceId.make("cursor");
    const threadId = ThreadId.make("cursor-steps-thread");
    const modelSelection = { instanceId, model: "composer-2.5" };
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspace,
    });
    const adapter = yield* makeCursorAdapterV2({
      instanceId,
      settings: yield* decodeCursorSettings({}),
      environment: { HOME: workspace },
    }).pipe(
      Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
        assertComplete: Effect.void,
        open: () =>
          Effect.succeed({
            agentId: "native-cursor-steps",
            listMessages: Effect.succeed([]),
            close: Effect.void,
            send: (input) =>
              Effect.gen(function* () {
                for (const update of updates) {
                  if (input.onDelta !== undefined) {
                    yield* input.onDelta(update).pipe(Effect.orDie);
                  }
                }
                return {
                  agentId: "native-cursor-steps",
                  runId: "native-cursor-steps-run",
                  wait: Effect.succeed({
                    id: "native-cursor-steps-run",
                    requestId: "native-request",
                    status: "finished" as const,
                    model: { id: "composer-2.5" },
                    durationMs: 1,
                  }),
                  cancel: Effect.void,
                };
              }),
          }),
      }),
      Effect.provide(TestProviderHost.layer({ cwd: workspace })),
    );
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("cursor-steps-session"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const now = yield* DateTime.now;
    yield* runtime.startTurn({
      threadId,
      providerThread,
      modelSelection,
      runtimePolicy,
      runId: RunId.make("cursor-steps-run"),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make("cursor-steps-attempt"),
      rootNodeId: NodeId.make("cursor-steps-root"),
      appThread: {
        id: threadId,
        projectId: ProjectId.make("cursor-steps-project"),
        createdBy: "user",
        creationSource: "web",
        title: "Cursor steps",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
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
      message: {
        messageId: MessageId.make("cursor-steps-message"),
        createdBy: "user",
        creationSource: "web",
        text: "look around",
        attachments: [],
      },
    });
    return yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
  });

  it.effect.each(["text-delta", "thinking-delta", "finished"] as const)(
    "keeps one answer when Cursor resumes a step after %s without turn-ended",
    (cut) =>
      Effect.gen(function* () {
        const answer = "The work is done.";
        const events = yield* eventsOfTurn([
          { type: "step-started", stepId: 1 },
          ...(cut === "finished"
            ? [
                { type: "text-delta" as const, text: answer },
                { type: "step-completed" as const, stepId: 1, stepDurationMs: 1 },
              ]
            : [{ type: cut, text: "The wor" }]),
          { type: "step-started", stepId: 2 },
          { type: "text-delta", text: "The work " },
          { type: "text-delta", text: "is done." },
          { type: "step-completed", stepId: 2, stepDurationMs: 1 },
          { type: "turn-ended" },
        ]);
        const messages = new Map<string, string>();
        const rows = new Map<string, string>();
        for (const event of events) {
          if (event.type === "message.updated") messages.set(event.message.id, event.message.text);
          if (event.type !== "turn_item.updated") continue;
          const item = event.turnItem;
          if (item.type === "assistant_message" || item.type === "reasoning")
            rows.set(item.id, item.text);
        }
        assert.deepEqual([...messages.values()].filter(Boolean), [answer]);
        assert.deepEqual([...rows.values()].filter(Boolean), [answer]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect("keeps matching answers on either side of a Cursor steer", () =>
    Effect.gen(function* () {
      const events = yield* eventsOfTurn([
        { type: "step-started", stepId: 1 },
        { type: "text-delta", text: "Done." },
        {
          type: "user-message-appended",
          userMessage: { type: "user_message", session_id: "session", text: "Again" },
        },
        { type: "step-started", stepId: 2 },
        { type: "text-delta", text: "Done." },
        { type: "step-completed", stepId: 2, stepDurationMs: 1 },
        { type: "turn-ended" },
      ]);
      const replies = events.flatMap((e) =>
        e.type === "message.updated" && !e.message.streaming ? [e.message.text] : [],
      );
      assert.deepEqual(replies, ["Done.", "Done."]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("ends unfinished Cursor tool inputs without handing off a draft plan", () =>
    Effect.gen(function* () {
      const partial = { type: "partial-tool-call", modelCallId: "draft" } as const;
      const events = yield* eventsOfTurn([
        { ...partial, callId: "read", toolCall: { type: "read", args: { path: "a" } } },
        {
          ...partial,
          callId: "todo",
          toolCall: {
            type: "updateTodos",
            args: { todos: [{ content: "Read", status: "pending" }] },
          },
        },
        { ...partial, callId: "draft", toolCall: { type: "createPlan", args: { plan: "1. Re" } } },
        {
          type: "tool-call-completed",
          modelCallId: "retry",
          callId: "answer",
          toolCall: {
            type: "createPlan",
            args: { plan: "1. Read it." },
            result: { status: "success", value: {} },
          },
        },
        { type: "turn-ended" },
      ]);
      const items = new Map<string, string>();
      const active: string[] = [];
      for (const event of events) {
        if (
          event.type === "plan.updated" &&
          event.plan.kind === "proposed_plan" &&
          event.plan.status === "active"
        )
          active.push(event.plan.markdown);
        if (event.type !== "turn_item.updated") continue;
        const item = event.turnItem;
        if (item.nativeItemRef?.nativeId) items.set(item.nativeItemRef.nativeId, item.status);
        if (item.type === "proposed_plan" && item.status === "cancelled") {
          assert.equal(item.markdown, "");
          assert.isFalse(item.streaming);
        }
      }
      assert.deepEqual(Object.fromEntries(items), {
        read: "interrupted",
        todo: "interrupted",
        draft: "cancelled",
        answer: "completed",
      });
      assert.deepEqual(active, ["1. Read it."]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("does not offer a plan Cursor failed to create", () =>
    Effect.gen(function* () {
      const events = yield* eventsOfTurn([
        {
          type: "tool-call-completed",
          modelCallId: "attempt",
          callId: "draft",
          toolCall: { type: "createPlan", args: { plan: "1. Re" }, result: { status: "error" } },
        },
      ]);
      const plan = events.findLast((event) => event.type === "plan.updated");
      assert.equal(plan?.plan.status, "draft");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect.each(["turn-ended", "stream-close"] as const)(
    "drops a repeated Cursor answer even when step 2 ends via %s without step-completed",
    (ending) =>
      Effect.gen(function* () {
        const answer = "The work is done.";
        const events = yield* eventsOfTurn([
          { type: "step-started", stepId: 1 },
          { type: "text-delta", text: answer },
          { type: "step-completed", stepId: 1, stepDurationMs: 1 },
          { type: "step-started", stepId: 2 },
          { type: "text-delta", text: answer },
          ...(ending === "turn-ended" ? [{ type: "turn-ended" as const }] : []),
        ]);
        const messages = new Map<string, string>();
        for (const event of events) {
          if (event.type === "message.updated") messages.set(event.message.id, event.message.text);
        }
        assert.deepEqual([...messages.values()].filter(Boolean), [answer]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect("cancels an earlier partial plan as soon as the replacement plan completes", () =>
    Effect.gen(function* () {
      const events = yield* eventsOfTurn([
        {
          type: "partial-tool-call",
          modelCallId: "draft",
          callId: "draft",
          toolCall: { type: "createPlan", args: { plan: "1. Re" } },
        },
        {
          type: "tool-call-completed",
          modelCallId: "retry",
          callId: "answer",
          toolCall: {
            type: "createPlan",
            args: { plan: "1. Read it." },
            result: { status: "success", value: {} },
          },
        },
        { type: "text-delta", text: "Plan ready." },
        { type: "turn-ended" },
      ]);
      const answerCompletedIndex = events.findIndex(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "answer" &&
          event.turnItem.status === "completed",
      );
      const textStartedIndex = events.findIndex(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      const draftCancelledIndex = events.findIndex(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "draft" &&
          event.turnItem.status === "cancelled",
      );
      assert.isAbove(answerCompletedIndex, -1);
      assert.isAbove(draftCancelledIndex, -1);
      assert.isBelow(draftCancelledIndex, textStartedIndex);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  // Subagent steps are Cursor's own messages as JSON, which leaves out every empty field.
  it.effect(
    "shows a subagent's folder, lint and MCP steps when Cursor leaves out empty lists",
    () =>
      Effect.gen(function* () {
        const updates = [
          {
            type: "tool-call-completed",
            modelCallId: "native-model-call",
            callId: "task-1",
            toolCall: {
              type: "task",
              args: { description: "Look around", prompt: "Look around" },
              result: {
                status: "success",
                value: {
                  isBackground: false,
                  backgroundReason: "unspecified",
                  conversationSteps: [
                    {
                      toolCall: {
                        toolCallId: "ls",
                        lsToolCall: {
                          args: { path: "/repo" },
                          result: {
                            success: {
                              directoryTreeRoot: {
                                absPath: "/repo",
                                childrenDirs: [
                                  { absPath: "/repo/src", childrenFiles: [{ name: "a.ts" }] },
                                  { absPath: "/repo/empty" },
                                ],
                                childrenFiles: [{ name: "README.md" }],
                              },
                            },
                          },
                        },
                      },
                    },
                    {
                      toolCall: { toolCallId: "ls-none", lsToolCall: { result: { success: {} } } },
                    },
                    {
                      toolCall: {
                        toolCallId: "lints",
                        readLintsToolCall: { args: {}, result: { success: {} } },
                      },
                    },
                    {
                      toolCall: {
                        toolCallId: "lints-file",
                        readLintsToolCall: {
                          args: { paths: ["/repo/src/a.ts"] },
                          result: { success: { fileDiagnostics: [{ path: "/repo/src/a.ts" }] } },
                        },
                      },
                    },
                    {
                      toolCall: {
                        toolCallId: "mcp",
                        mcpToolCall: {
                          args: { providerIdentifier: "reports", toolName: "clear" },
                          result: { success: {} },
                        },
                      },
                    },
                    { assistantMessage: { text: "Nothing special here." } },
                  ],
                },
              },
            },
          },
          { type: "text-delta", text: "All done." },
        ] as unknown as ReadonlyArray<InteractionUpdate>;
        const events = yield* eventsOfTurn(updates);
        const items = events.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        const isTurnItem = Schema.is(OrchestrationV2TurnItem);
        assert.deepEqual(
          items.filter((item) => !isTurnItem(item)),
          [],
        );
        assert.deepEqual(
          items.flatMap((item): ReadonlyArray<ReadonlyArray<unknown>> =>
            item.type === "file_search"
              ? [[item.pattern, item.results?.map((result) => result.fileName)]]
              : item.type === "dynamic_tool"
                ? [[item.toolName, item.status]]
                : [],
          ),
          [
            ["/repo", ["/repo/README.md", "/repo/src/a.ts"]],
            [undefined, undefined],
            ["", undefined],
            ["/repo/src/a.ts", undefined],
            ["mcp__reports__clear", "completed"],
          ],
        );
        assert.include(
          items.flatMap((item) => (item.type === "assistant_message" ? [item.text] : [])),
          "All done.",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect("keeps commands and their output apart when Cursor reuses a call id", () =>
    Effect.gen(function* () {
      const shell = (modelCallId: string, command: string) => ({
        type: "tool-call-started" as const,
        modelCallId,
        callId: "tool",
        toolCall: { type: "shell" as const, args: { command } },
      });
      const first = shell("one", "pwd");
      const second = shell("two", "ls");
      const events = yield* eventsOfTurn([
        first,
        { type: "shell-output-delta", event: { case: "stdout", value: { data: "here" } } },
        second,
        { type: "shell-output-delta", event: { case: "stdout", value: { data: "file" } } },
        { ...first, type: "tool-call-completed" },
        { ...second, type: "tool-call-completed" },
        first, // Replayed after both completions.
      ] as unknown as ReadonlyArray<InteractionUpdate>);
      const rows = new Map<string, [string, string, string | undefined]>();
      for (const event of events) {
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
          continue;
        const item = event.turnItem;
        assert.equal(item.nativeItemRef?.nativeId, "tool");
        rows.set(item.id, [item.input, item.status, item.output]);
      }
      assert.deepEqual(
        [...rows.values()],
        [
          ["pwd", "completed", "here"],
          ["ls", "completed", "file"],
        ],
      );
      assert.deepEqual(
        events.flatMap((event) => (event.type === "command_output.delta" ? [event.itemId] : [])),
        [...rows.keys()],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("separates plans, tasks and nested tools when a new Cursor step reuses ids", () =>
    Effect.gen(function* () {
      const calls = ["one", "two"].flatMap((modelCallId) => [
        {
          type: "tool-call-completed",
          modelCallId,
          callId: "plan",
          toolCall: {
            type: "createPlan",
            args: { plan: modelCallId },
            result: { status: "success", value: {} },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId,
          callId: "task",
          toolCall: {
            type: "task",
            args: { description: modelCallId, prompt: modelCallId },
            result: {
              status: "success",
              value: {
                conversationSteps: ["a", "b"].map((path) => ({
                  toolCall: {
                    readToolCall: { args: { path }, result: { success: { content: "text" } } },
                  },
                })),
              },
            },
          },
        },
      ]);
      const events = yield* eventsOfTurn(calls as unknown as ReadonlyArray<InteractionUpdate>);
      const plans = events.flatMap((e) => (e.type === "plan.updated" ? [e.plan.id] : []));
      const tasks = events.flatMap((e) => (e.type === "subagent.updated" ? [e.subagent] : []));
      const reads = events.flatMap((e) =>
        e.type === "turn_item.updated" &&
        e.turnItem.type === "dynamic_tool" &&
        e.turnItem.toolName === "Read"
          ? [e.turnItem.id]
          : [],
      );
      assert.equal(new Set(plans).size, 2);
      assert.equal(new Set(tasks.map((t) => t.childThreadId)).size, 2);
      assert.equal(new Set(tasks.map((t) => t.id)).size, 2);
      assert.equal(new Set(reads).size, 4);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("passes on a running command's output in the shape the Cursor SDK sends it", () =>
    Effect.gen(function* () {
      const shell = { type: "shell", args: { command: "make" } };
      const events = yield* eventsOfTurn([
        { type: "tool-call-started", modelCallId: "m", callId: "make", toolCall: shell },
        { type: "shell-output-delta", event: { case: "start", value: {} } },
        { type: "shell-output-delta", event: { case: "stdout", value: { data: "one\n" } } },
        { type: "shell-output-delta", event: { case: "stderr", value: { data: "two\n" } } },
        { type: "shell-output-delta", event: { case: "exit", value: { cwd: "/repo" } } },
      ] as unknown as ReadonlyArray<InteractionUpdate>);
      assert.deepEqual(
        events.flatMap((event) => (event.type === "command_output.delta" ? [event.chunk] : [])),
        ["one\n", "two\n"],
      );
      // The turn ended without the command's own result, so its card keeps what was streamed.
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status !== "running"
            ? [event.turnItem.output]
            : [],
        ),
        ["one\ntwo\n"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it("keeps the files and counts a subagent's search found", () => {
    const found = (workspaceResult: unknown) =>
      nestedToolCallFromEnvelope({
        toolCallId: "grep",
        grepToolCall: {
          args: { pattern: "x" },
          result: { success: { workspaceResults: { "/repo": workspaceResult } } },
        },
      })?.toolCall.result;
    assert.deepEqual(found({ files: { files: ["./a.ts"], totalFiles: 1 } }), {
      status: "success",
      value: {
        workspaceResults: { "/repo": { type: "files", output: { files: ["./a.ts"], count: 1 } } },
      },
    } as never);
    assert.deepEqual(found({ count: { counts: [{ file: "./a.ts", count: 3 }] } }), {
      status: "success",
      value: {
        workspaceResults: {
          "/repo": { type: "count", output: { counts: [{ file: "./a.ts", count: 3 }], total: 1 } },
        },
      },
    } as never);
  });

  it.effect("labels file changes without a path by their tool instead of failing the turn", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-search-" });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-pathless-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const completed = (callId: string, toolCall: unknown) =>
        ({
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId,
          toolCall,
        }) as InteractionUpdate;
      const failed = { status: "error", error: "path: Invalid input" };
      const edited = {
        status: "success",
        value: { linesAdded: 1, linesRemoved: 0, diffString: "+x" },
      };
      // Models sometimes send these without a path.
      const updates: ReadonlyArray<InteractionUpdate> = [
        completed("edit-failed", { type: "edit", args: {}, result: failed }),
        completed("read-failed", { type: "read", args: {}, result: failed }),
        completed("edit-none", { type: "edit", args: {}, result: edited }),
        completed("delete-empty", { type: "delete", args: { path: "" }, result: edited }),
        completed("edit-real", { type: "edit", args: { path: "src/a.ts" }, result: edited }),
      ];
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        settings: yield* decodeCursorSettings({}),
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-pathless",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.gen(function* () {
                  for (const update of updates) {
                    if (input.onDelta !== undefined) {
                      yield* input.onDelta(update).pipe(Effect.orDie);
                    }
                  }
                  return {
                    agentId: "native-cursor-pathless",
                    runId: "native-cursor-run",
                    wait: Effect.succeed({
                      id: "native-cursor-run",
                      requestId: "native-request",
                      status: "finished" as const,
                      model: { id: "composer-2.5" },
                      durationMs: 1,
                    }),
                    cancel: Effect.void,
                  };
                }),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-pathless-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-pathless-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-pathless-attempt"),
        rootNodeId: NodeId.make("cursor-pathless-root"),
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-pathless-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Cursor search results",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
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
        message: {
          messageId: MessageId.make("cursor-pathless-message"),
          createdBy: "user",
          creationSource: "web",
          text: "inspect the workspace",
          attachments: [],
        },
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.deepEqual(
        events.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])),
        ["completed"],
      );
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const isTurnItem = Schema.is(OrchestrationV2TurnItem);
      assert.deepEqual(
        items.filter((item) => !isTurnItem(item)),
        [],
      );
      assert.deepEqual(
        items.flatMap((item) =>
          item.type === "file_change" && item.status !== "running" ? [item.fileName] : [],
        ),
        ["edit", "edit", "delete", "src/a.ts"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it("maps Cursor auto and model parameters to SDK selections", () => {
    assert.deepEqual(
      cursorSdkModelSelection({
        instanceId: ProviderInstanceId.make("cursor"),
        model: "auto",
        options: [
          { id: "thinking", value: "high" },
          { id: "contextWindow", value: "1m" },
          { id: "fastMode", value: true },
        ],
      }),
      {
        id: "default",
        params: [
          { id: "thinking", value: "high" },
          { id: "context", value: "1m" },
          { id: "fast", value: "true" },
        ],
      },
    );
  });

  it("maps runtime modes to the SDK sandbox and auto-review controls", () => {
    const base = {
      interactionMode: "default" as const,
      cwd: "/tmp/cursor-adapter",
    };
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "full-access",
      }),
      {
        autoReview: false,
        sandboxEnabled: false,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "auto-accept-edits",
      }),
      {
        autoReview: false,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "auto",
      }),
      {
        autoReview: true,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "approval-required",
      }),
      {
        autoReview: true,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "full-access",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      }),
      {
        autoReview: false,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy({
        ...base,
        runtimeMode: "approval-required",
        approvalPolicy: "never",
        sandboxPolicy: { type: "dangerFullAccess" },
      }),
      {
        autoReview: false,
        sandboxEnabled: false,
      },
    );
  });

  it("loads the user's Cursor settings layers in every runtime mode", () => {
    // The SDK loads no rules, skills, hooks, or MCP config from disk unless
    // settingSources names them, so an omitted list silently drops AGENTS.md.
    for (const runtimeMode of ["full-access", "auto-accept-edits", "approval-required"] as const) {
      const options = makeCursorAgentOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "composer-2.5",
        },
        runtimePolicy: { runtimeMode, interactionMode: "default", cwd: "/workspace" },
        threadId: ThreadId.make("thread-cursor-setting-sources"),
        mcpSession: undefined,
      });
      assert.deepEqual(options.local?.settingSources, [
        "project",
        "user",
        "team",
        "mdm",
        "plugins",
      ]);
    }
  });

  it("injects thread-scoped MCP credentials without logging them", () => {
    const threadId = ThreadId.make("thread-cursor-mcp");
    const mcpSession = {
      environmentId: EnvironmentId.make("environment-cursor-mcp"),
      threadId,
      providerSessionId: "mcp-session-cursor",
      providerInstanceId: ProviderInstanceId.make("cursor"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-cursor-mcp-token",
      browserToolsAvailable: true,
      tools: {
        servers: [
          {
            name: "reports",
            transport: {
              type: "http" as const,
              url: "https://reports.invalid/mcp",
              headers: [],
              oauth: {
                clientId: "public-client",
                clientSecret: { value: "fixture-secret", sensitive: true },
              },
            },
          },
        ],
        disabledSkills: [],
        fingerprint: "fixture",
      },
    };

    assert.deepEqual(cursorMcpServers(mcpSession), {
      reports: {
        type: "http",
        url: "https://reports.invalid/mcp",
        headers: {},
        auth: { CLIENT_ID: "public-client", CLIENT_SECRET: "fixture-secret" },
      },
      "t3-code": {
        type: "http",
        url: "http://127.0.0.1:43123/mcp",
        headers: {
          Authorization: "Bearer secret-cursor-mcp-token",
        },
      },
    });

    const options = makeCursorAgentOptions({
      apiKey: "secret-cursor-api-key",
      modelSelection: {
        instanceId: ProviderInstanceId.make("cursor"),
        model: "composer-2.5",
      },
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
      },
      threadId,
      mcpSession,
    });
    assert.deepEqual(options.mcpServers, cursorMcpServers(mcpSession));

    const logged = JSON.stringify(CursorAgentSdk.loggedCursorAgentOptions(options));
    assert.notInclude(logged, "secret-cursor-api-key");
    assert.notInclude(logged, "secret-cursor-mcp-token");
  });

  it("recognizes direct and SDK-wrapped abort failures as cancellation", () => {
    assert.isTrue(CursorAgentSdk.isCursorCancellationError({ name: "AbortError" }));
    assert.isTrue(
      CursorAgentSdk.isCursorCancellationError({
        name: "ConnectError",
        cause: {
          name: "ConnectError",
          cause: { name: "AbortError" },
        },
      }),
    );
    assert.isFalse(CursorAgentSdk.isCursorCancellationError(new Error("request failed")));
    assert.isFalse(CursorAgentSdk.isCursorCancellationError(null));
  });

  it("preserves failed nested read calls when Cursor omits their path", () => {
    assert.deepEqual(
      nestedToolCallFromEnvelope({
        toolCallId: "tool:failed-read",
        readToolCall: {
          args: {},
          result: { error: "File path was not provided." },
        },
      }),
      {
        callId: "tool:failed-read",
        toolCall: {
          type: "read",
          args: { path: "<unknown path>" },
          result: {
            status: "error",
            error: "File path was not provided.",
          },
        },
      },
    );
  });

  it.effect(
    "Cursor sends standing orchestration instructions on first turn after model handoff (runOrdinal > 1)",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-v2-handoff-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-handoff-thread");
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test-env"),
          threadId,
          providerSessionId: "cursor-handoff-mcp",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer cursor-handoff-token",
          browserToolsAvailable: true,
        });
        const sentMessages: Array<string> = [];
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          settings: yield* decodeCursorSettings({}),
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "cursor-handoff-agent",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: ({ message }) =>
                  Effect.sync(() => {
                    sentMessages.push(typeof message === "string" ? message : message.text);
                    return {
                      agentId: "cursor-handoff-agent",
                      runId: "cursor-handoff-run-1",
                      wait: Effect.succeed({
                        id: "cursor-handoff-run-1",
                        requestId: "req-1",
                        status: "finished" as const,
                        model: { id: "composer-2.5" },
                        durationMs: 1,
                      }),
                      cancel: Effect.void,
                    };
                  }),
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-handoff-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const appThread = {
          id: threadId,
          projectId: ProjectId.make("cursor-handoff-project"),
          createdBy: "user" as const,
          creationSource: "web" as const,
          title: "Cursor handoff",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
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
        };
        // Chat ran turn 1 on another model, then handed off to a fresh Cursor provider thread (providerTurnOrdinal=1, runOrdinal=2).
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          runId: RunId.make("cursor-handoff-run"),
          runOrdinal: 2,
          providerTurnOrdinal: 1,
          nativeThreadHasTurns: false,
          attemptId: RunAttemptId.make("cursor-handoff-attempt"),
          rootNodeId: NodeId.make("cursor-handoff-root"),
          appThread,
          message: {
            messageId: MessageId.make("cursor-handoff-message"),
            createdBy: "user",
            creationSource: "web",
            text: "Take over from here.",
            attachments: [],
          },
        });
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        assert.include(
          sentMessages[0]!,
          "<t3_code_orchestration_instructions>",
          "first turn on a fresh Cursor native session after handoff must deliver standing orchestration instructions",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect(
    "Cursor re-sends standing orchestration instructions after explicit compaction (/compress)",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-v2-compact-rules-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-compact-rules-thread");
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test-env"),
          threadId,
          providerSessionId: "cursor-compact-mcp",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer cursor-compact-token",
          browserToolsAvailable: true,
        });
        const sentMessages: Array<string> = [];
        let calls = 0;
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          settings: yield* decodeCursorSettings({}),
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "cursor-compact-agent",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: ({ message }) =>
                  Effect.sync(() => {
                    calls += 1;
                    sentMessages.push(typeof message === "string" ? message : message.text);
                    return {
                      agentId: "cursor-compact-agent",
                      runId: `cursor-compact-run-${calls}`,
                      wait: Effect.succeed({
                        id: `cursor-compact-run-${calls}`,
                        requestId: `req-${calls}`,
                        status: "finished" as const,
                        model: { id: "composer-2.5" },
                        durationMs: 1,
                      }),
                      cancel: Effect.void,
                    };
                  }),
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-compact-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const appThread = {
          id: threadId,
          projectId: ProjectId.make("cursor-compact-project"),
          createdBy: "user" as const,
          creationSource: "web" as const,
          title: "Cursor compact rules",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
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
        };
        const turn = (ordinal: number, text: string) => ({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          appThread,
          runId: RunId.make(`cursor-compact-${ordinal}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`cursor-compact-attempt-${ordinal}`),
          rootNodeId: NodeId.make(`cursor-compact-root-${ordinal}`),
          message: {
            messageId: MessageId.make(`cursor-compact-msg-${ordinal}`),
            createdBy: "user" as const,
            creationSource: "web" as const,
            text,
            attachments: [],
          },
        });
        yield* runtime.startTurn(turn(1, "Start work."));
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        assert.include(sentMessages[0]!, "<t3_code_orchestration_instructions>");

        yield* runtime.compactThread!(turn(2, "/compress"));
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        assert.equal(sentMessages[1], "/compress");

        yield* runtime.startTurn(turn(3, "Continue after compress."));
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        assert.include(
          sentMessages[2]!,
          "<t3_code_orchestration_instructions>",
          "Cursor must re-send standing orchestration instructions after /compress, not only runtime_info",
        );

        const request = "/workspace/src/file.ts:12 needs a fix.";
        for (const [index, text] of [
          "/compress",
          "/apps/web:deploy preview",
          request,
          "Continue.",
        ].entries()) {
          const input = turn(index + 4, text);
          yield* text === "/compress" ? runtime.compactThread!(input) : runtime.startTurn(input);
          yield* runtime.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          );
        }
        assert.equal(sentMessages[3], "/compress");
        assert.equal(sentMessages[4], "/apps/web:deploy preview");
        assert.include(sentMessages[5]!, "<t3_code_orchestration_instructions>");
        assert.include(sentMessages[5]!, request);
        assert.equal(sentMessages[6], "Continue.");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect(
    "Cursor re-sends its instructions after re-attach, which cannot tell whether Cursor compressed meanwhile",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-v2-reattach-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-reattach-thread");
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const sentMessages: Array<string> = [];
        let calls = 0;
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          settings: yield* decodeCursorSettings({}),
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "cursor-reattach-agent",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: ({ message }) =>
                  Effect.sync(() => {
                    calls += 1;
                    sentMessages.push(typeof message === "string" ? message : message.text);
                    return {
                      agentId: "cursor-reattach-agent",
                      runId: `cursor-reattach-run-${calls}`,
                      wait: Effect.succeed({
                        id: `cursor-reattach-run-${calls}`,
                        requestId: `req-${calls}`,
                        status: "finished" as const,
                        model: { id: "composer-2.5" },
                        durationMs: 1,
                      }),
                      cancel: Effect.void,
                    };
                  }),
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const now = yield* DateTime.now;
        const makeAppThread = (providerThreadId: typeof ProviderThreadId.Type) => ({
          id: threadId,
          projectId: ProjectId.make("cursor-reattach-project"),
          createdBy: "user" as const,
          creationSource: "web" as const,
          title: "Cursor reattach",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThreadId,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        });

        const firstRuntime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-reattach-session-1"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* firstRuntime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* firstRuntime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          appThread: makeAppThread(providerThread.id),
          runId: RunId.make("cursor-reattach-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("cursor-reattach-a1"),
          rootNodeId: NodeId.make("cursor-reattach-r1"),
          message: {
            messageId: MessageId.make("cursor-reattach-m1"),
            createdBy: "user",
            creationSource: "web",
            text: "First turn.",
            attachments: [],
          },
        });
        yield* firstRuntime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        assert.include(sentMessages[0]!, "<runtime_info>");

        // Fresh session runtime resuming the same Cursor agentId after restart / idle release.
        const secondRuntime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-reattach-session-2"),
          modelSelection,
          runtimePolicy,
        });
        const resumed = yield* secondRuntime.resumeThread({ providerThread });
        yield* secondRuntime.startTurn({
          threadId,
          providerThread: resumed,
          modelSelection,
          runtimePolicy,
          appThread: makeAppThread(resumed.id),
          runId: RunId.make("cursor-reattach-2"),
          runOrdinal: 2,
          providerTurnOrdinal: 2,
          nativeThreadHasTurns: true,
          attemptId: RunAttemptId.make("cursor-reattach-a2"),
          rootNodeId: NodeId.make("cursor-reattach-r2"),
          message: {
            messageId: MessageId.make("cursor-reattach-m2"),
            createdBy: "user",
            creationSource: "web",
            text: "After restart.",
            attachments: [],
          },
        });
        yield* secondRuntime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        // Cursor reports no compaction, so a re-opened agent gets one fresh copy.
        assert.include(sentMessages[1]!, "<runtime_info>");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect("[#62637] stops a run that keeps repeating its answer without turn-ended", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "cursor-v2-repeat-",
      });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-repeat-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      let cancelled = false;
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        settings: yield* decodeCursorSettings({}),
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-repeat",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.succeed({
                  agentId: "native-cursor-repeat",
                  runId: "cursor-repeat-run",
                  // Cursor's SDK resumes from its checkpoint whenever the stream drops before turn-ended,
                  // so each pass is a new step with no tool, prompt or steer behind it.
                  wait: Effect.gen(function* () {
                    const emitDelta = (update: InteractionUpdate) =>
                      (input.onDelta?.(update) ?? Effect.void).pipe(Effect.orDie);
                    for (let stepId = 0; stepId < 10 && !cancelled; stepId++) {
                      yield* emitDelta({ type: "step-started", stepId });
                      yield* emitDelta({ type: "text-delta", text: "The work is done." });
                      yield* emitDelta({
                        type: "step-completed",
                        stepId,
                        stepDurationMs: 1,
                      });
                    }
                    return {
                      id: "cursor-repeat-run",
                      requestId: "req-repeat",
                      status: cancelled ? ("cancelled" as const) : ("finished" as const),
                      model: { id: "composer-2.5" },
                      durationMs: 1,
                    };
                  }),
                  cancel: Effect.sync(() => {
                    cancelled = true;
                  }),
                }),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const now = yield* DateTime.now;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-repeat-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-repeat-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Cursor repeat",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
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
        runId: RunId.make("cursor-repeat-1"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-repeat-a1"),
        rootNodeId: NodeId.make("cursor-repeat-r1"),
        message: {
          messageId: MessageId.make("cursor-repeat-m1"),
          createdBy: "user",
          creationSource: "web",
          text: "hi",
          attachments: [],
        },
      });
      const terminalEvent = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      const terminal = Option.getOrThrow(terminalEvent);
      assert.isTrue(cancelled, "the run repeated its answer until the SDK gave up");
      assert.equal(terminal.status, "completed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect(
    "lets a run continue past its answer after turn-ended, a tool call, a web search or a steer",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-v2-repeat-ok-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-repeat-ok-thread");
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        let cancelled = false;
        const answered = yield* Deferred.make<void>();
        const steered = yield* Deferred.make<void>();
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          settings: yield* decodeCursorSettings({}),
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "native-cursor-repeat-ok",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: (input) => {
                  let stepId = 0;
                  const emitDelta = (update: InteractionUpdate) =>
                    (input.onDelta?.(update) ?? Effect.void).pipe(Effect.orDie);
                  const answerTwice = Effect.gen(function* () {
                    for (let pass = 0; pass < 2; pass++) {
                      yield* emitDelta({ type: "step-started", stepId });
                      yield* emitDelta({ type: "text-delta", text: "The work is done." });
                      yield* emitDelta({
                        type: "step-completed",
                        stepId: stepId++,
                        stepDurationMs: 1,
                      });
                    }
                  });
                  const call = {
                    callId: "read",
                    modelCallId: "model-call",
                    toolCall: { type: "read" as const, args: { path: "a.ts" } },
                  };
                  return Effect.succeed({
                    agentId: "native-cursor-repeat-ok",
                    runId: "cursor-repeat-ok-run",
                    wait: Effect.gen(function* () {
                      // Cursor runs web search and fetch on its side: it lists the requests but sends
                      // no tool-call updates for them.
                      for (const callCount of [8, 8, 0]) {
                        yield* emitDelta({ type: "step-started", stepId });
                        yield* emitDelta({ type: "text-delta", text: "Checking sources." });
                        yield* emitDelta({ type: "tool-requests-listed", callCount });
                        yield* emitDelta({
                          type: "step-completed",
                          stepId: stepId++,
                          stepDurationMs: 1,
                        });
                      }
                      yield* emitDelta({ type: "turn-ended" });
                      yield* answerTwice;
                      yield* emitDelta({ type: "turn-ended" });
                      yield* answerTwice;
                      yield* emitDelta({ type: "tool-call-started", ...call });
                      yield* emitDelta({ type: "tool-call-completed", ...call });
                      yield* answerTwice;
                      yield* Deferred.succeed(answered, undefined);
                      yield* Deferred.await(steered);
                      yield* answerTwice;
                      yield* emitDelta({ type: "turn-ended" });
                      return {
                        id: "cursor-repeat-ok-run",
                        requestId: "req-ok",
                        status: "finished" as const,
                        model: { id: "composer-2.5" },
                        durationMs: 1,
                      };
                    }),
                    steer: () =>
                      Deferred.succeed(steered, undefined).pipe(
                        Effect.as("complete_delivered" as const),
                      ),
                    cancel: Effect.sync(() => {
                      cancelled = true;
                    }),
                  });
                },
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const now = yield* DateTime.now;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-repeat-ok-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CursorAgentSdk.CURSOR_PROVIDER,
          nativeTurnId: "cursor-repeat-ok-run",
        });
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-repeat-ok-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor repeat ok",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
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
          runId: RunId.make("cursor-repeat-ok-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("cursor-repeat-ok-a1"),
          rootNodeId: NodeId.make("cursor-repeat-ok-r1"),
          message: {
            messageId: MessageId.make("cursor-repeat-ok-m1"),
            createdBy: "user",
            creationSource: "web",
            text: "hi",
            attachments: [],
          },
        });
        yield* Deferred.await(answered);
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make("cursor-repeat-ok-1"),
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("cursor-repeat-ok-m2"),
            createdBy: "user",
            creationSource: "web",
            text: "One more thing.",
            attachments: [],
          },
        });
        const terminalEvent = yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        const terminal = Option.getOrThrow(terminalEvent);
        assert.isFalse(cancelled);
        assert.equal(terminal.status, "completed");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect(
    "keeps stepOpen when Cursor rejects a steer so a resumed step still drops the draft",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-steer-reject-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-steer-reject-thread");
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = {
          cwd: workspace,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          modelSelection,
        };
        const partialSent = yield* Deferred.make<void>();
        const steerTried = yield* Deferred.make<void>();
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          settings: yield* decodeCursorSettings({}),
          environment: {},
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "cursor-steer-reject-agent",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: (input) => {
                  const emitDelta = (update: InteractionUpdate) =>
                    (input.onDelta?.(update) ?? Effect.void).pipe(Effect.orDie);
                  return Effect.succeed({
                    agentId: "cursor-steer-reject-agent",
                    runId: "cursor-steer-reject-run",
                    wait: Effect.gen(function* () {
                      yield* emitDelta({ type: "step-started", stepId: 1 });
                      yield* emitDelta({ type: "text-delta", text: "The wor" });
                      yield* Deferred.succeed(partialSent, undefined);
                      yield* Deferred.await(steerTried);
                      // Stream broke before step-completed; Cursor resumes the step afresh.
                      yield* emitDelta({ type: "step-started", stepId: 2 });
                      yield* emitDelta({ type: "text-delta", text: "The work is done." });
                      yield* emitDelta({ type: "step-completed", stepId: 2, stepDurationMs: 1 });
                      yield* emitDelta({ type: "turn-ended" });
                      return {
                        id: "cursor-steer-reject-run",
                        requestId: "req-reject",
                        status: "finished" as const,
                        model: { id: "composer-2.5" },
                        durationMs: 1,
                      };
                    }),
                    steer: () => Effect.succeed("revert_to_followup" as const),
                    cancel: Effect.void,
                  });
                },
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const now = yield* DateTime.now;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-steer-reject-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CursorAgentSdk.CURSOR_PROVIDER,
          nativeTurnId: "cursor-steer-reject-run",
        });
        const recorded = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-steer-reject-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor steer reject",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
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
          runId: RunId.make("cursor-steer-reject-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("cursor-steer-reject-a1"),
          rootNodeId: NodeId.make("cursor-steer-reject-r1"),
          message: {
            messageId: MessageId.make("cursor-steer-reject-m1"),
            createdBy: "user",
            creationSource: "web",
            text: "hi",
            attachments: [],
          },
        });
        yield* Deferred.await(partialSent);
        yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make("cursor-steer-reject-1"),
            providerThread,
            providerTurnId,
            message: {
              messageId: MessageId.make("cursor-steer-reject-m2"),
              createdBy: "user",
              creationSource: "web",
              text: "Wait",
              attachments: [],
            },
          })
          .pipe(Effect.ignore);
        yield* Deferred.succeed(steerTried, undefined);
        const events = yield* Fiber.join(recorded);
        const messages = new Map<string, string>();
        for (const event of events) {
          if (event.type === "message.updated") messages.set(event.message.id, event.message.text);
        }
        assert.deepEqual([...messages.values()].filter(Boolean), ["The work is done."]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );
});
