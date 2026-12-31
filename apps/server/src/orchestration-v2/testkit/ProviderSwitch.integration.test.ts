import { vi } from "vite-plus/test";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ComposerContextId,
  type ChatAttachment,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  ScheduledTaskId,
  type RunId,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  TURN_STOPPED_CODE,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CommandPolicyCapabilityUnsupportedError } from "../CommandPolicy.ts";
import {
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  ClaudeProviderCapabilitiesV2,
} from "../Adapters/ClaudeAdapterV2.ts";
import {
  CodexProviderCapabilitiesV2,
  canReuseCodexContextUsage,
} from "../Adapters/CodexAdapterV2.ts";
import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/adapter";
import { CursorProviderCapabilitiesV2 } from "@t3tools/provider-cursor/testing";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as LegacyV1ThreadImporter from "../legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as ProjectionMaintenance from "../ProjectionMaintenance.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  CURSOR_MODEL_SELECTION,
  GROK_MODEL_SELECTION,
} from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

import { type CapturedTurn, makeTestAdapter } from "./ProviderSwitch.testkit.ts";

// Handoff and resume cases only pass conversation history. Use a fresh ordinary
// folder per test, keeping Git repositories for worktrees, undo, forks and merges.
const handoffWorkspace = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "provider-handoff-" })),
  Effect.provide(NodeFileSystem.layer),
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const threadId = ThreadId.make("thread:provider-switch");
const projectId = ProjectId.make("project:provider-switch");
const firstPrompt = "Respond with exactly: codex before switch";
const claudePrompt = "Respond with exactly: claude switched response";
const returnPrompt = "Respond with exactly: codex after return";
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
const GROK_DRIVER = ProviderDriverKind.make("acp");

const waitForIdle = Effect.fn("ProviderSwitchTest.waitForIdle")(function* (
  targetThreadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const projection = yield* orchestrator.getThreadProjection(targetThreadId);
    if (
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting"].includes(run.status),
      )
    ) {
      return projection;
    }
    yield* Effect.sleep("5 millis");
  }
  return yield* Effect.die(new Error("Provider switch test timed out waiting for idle"));
});

/** The background worker may have taken the undo already, which draining does not wait for. */
const waitForUndo = Effect.fn("ProviderSwitchTest.waitForUndo")(function* (
  targetThreadId: ThreadId,
  keptRuns: number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const { runs, thread } = yield* orchestrator.getThreadProjection(targetThreadId);
    if (thread.rollbackFailure != null) return;
    if (runs.every((run) => run.ordinal <= keptRuns || run.status === "rolled_back")) return;
    yield* Effect.sleep("5 millis");
  }
  return yield* Effect.die(new Error("Provider switch test timed out waiting for an undo"));
});

describe("orchestration v2 provider switching", () => {
  it.live.each([
    "compact-native",
    "compact-fallback",
    "compact-legacy",
    "large-current-input",
    "screenshot-native",
    "screenshot-fallback",
    "screenshot-pair-native",
    "screenshot-pair-fallback",
    "screenshot-eight-native",
    "screenshot-eight-fallback",
    "screenshot-large-model-native",
    "screenshot-reported-capacity-native",
    "screenshot-model-change-native",
    "screenshot-option-change-native",
    "screenshot-model-change-retry-native",
    "screenshot-option-change-retry-native",
    "prior-images-reasoning-change-replacement-native",
    "prior-images-reasoning-change-replacement-small-native",
    "prior-images-reasoning-change-native",
    "prior-images-turn-usage-native",
    "prior-images-turn-usage-replacement-native",
    "prior-images-turn-usage-model-change-native",
    "prior-images-turn-usage-option-change-retry-native",
    "prior-images-reasoning-change-retry-native",
    "prior-images-native",
    "prior-images-fallback",
    "imported-prior-images-native",
    "imported-prior-images-fallback",
    "prior-images-telemetry-native",
    "prior-images-unsent-native",
    "prior-images-replacement-native",
    "prior-images-legacy-replacement-native",
    "delivery-write-failure",
  ] as const)("preserves handoffs through %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* handoffWorkspace;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const reasoningScenario = scenario.includes("reasoning-change");
        const turnUsageScenario = reasoningScenario || scenario.includes("turn-usage");
        const modelScenario =
          scenario.includes("model") || scenario.includes("option-change") || reasoningScenario;
        const failStartOnce = yield* Ref.make(false);
        const failResumeOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const priorImages = scenario.includes("prior-images");
        const replaceNative = scenario.includes("replacement");
        const capacityScenario = modelScenario || scenario.includes("reported-capacity");
        const returning =
          scenario === "large-current-input" || scenario.includes("-change-") || priorImages;
        const targetSelection: ModelSelection = !modelScenario
          ? CLAUDE_MODEL_SELECTION
          : {
              ...CLAUDE_MODEL_SELECTION,
              ...(reasoningScenario
                ? { options: [{ id: "reasoningEffort", value: "low" }] }
                : scenario.includes("option-change")
                  ? { options: [{ id: "contextWindow", value: "1m" }] }
                  : { model: `${CLAUDE_MODEL_SELECTION.model}-large` }),
            };
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Original partial work" },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            ...(scenario.includes("retry") || scenario.includes("unsent") ? { failStartOnce } : {}),
            ...(replaceNative ? { failResumeOnce, nativeThreadGeneration: generation } : {}),
            ...(scenario.includes("reported-capacity")
              ? { initialContextUsage: { usedTokens: 999_999, maxTokens: 1_000_000 } }
              : {}),
            ...(turnUsageScenario
              ? {
                  canReuseContextUsage: canReuseCodexContextUsage,
                  tokenUsageByRunOrdinal: {
                    2: {
                      usedTokens: replaceNative ? 30_000 : 37_321,
                      maxTokens: replaceNative
                        ? scenario.includes("small")
                          ? 32_000
                          : 64_000
                        : 258_400,
                    },
                  },
                }
              : modelScenario
                ? {
                    getModelContextWindow: (selection: ModelSelection) =>
                      selection.model.endsWith("-large") ||
                      selection.options?.some(
                        (option) => option.id === "contextWindow" && option.value === "1m",
                      )
                        ? 1_000_000
                        : 32_000,
                  }
                : scenario === "large-current-input" || priorImages
                  ? { getModelContextWindow: () => 32_000 }
                  : {}),
            ...(scenario.endsWith("-native") || scenario === "large-current-input"
              ? { injectedHistory }
              : {}),
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const screenshot: ChatAttachment = {
            type: "image",
            id: "screenshot",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          };
          const screenshots = Array.from(
            {
              length:
                scenario.includes("eight") || capacityScenario
                  ? 8
                  : scenario.includes("pair")
                    ? 2
                    : 1,
            },
            (_, index) => ({ ...screenshot, id: `screenshot-${index}` }),
          );
          const targetOrdinal = returning ? 4 : 2;
          const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`regression:${ordinal}`),
              threadId,
              messageId: MessageId.make(`regression:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments:
                turnUsageScenario && ordinal === 2
                  ? Array.from({ length: 8 }, (_, index) => ({
                      ...screenshot,
                      id: `prior-${index}`,
                    }))
                  : turnUsageScenario && ordinal >= targetOrdinal
                    ? [screenshot, { ...screenshot, id: "current-2" }]
                    : scenario.startsWith("screenshot") && ordinal >= targetOrdinal
                      ? screenshots
                      : priorImages && ordinal === (scenario.startsWith("imported") ? 1 : 2)
                        ? [screenshot]
                        : [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
          const wait = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("regression:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Handoff regression",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
          yield* wait(1);
          const write = eventSink.write;
          const spy =
            scenario === "delivery-write-failure"
              ? vi.spyOn(eventSink, "write").mockImplementation((input) =>
                  input.events.some(
                    (event) =>
                      event.type === "context-handoff.updated" &&
                      event.payload.delivery?.status === "inline",
                  )
                    ? Effect.fail(
                        new EventSink.EventSinkWriteError({
                          eventCount: input.events.length,
                          cause: "bookkeeping unavailable",
                        }),
                      )
                    : write(input),
                )
              : undefined;
          yield* Effect.addFinalizer(() => Effect.sync(() => spy?.mockRestore()));
          const current = scenario.startsWith("compact")
            ? "/compact"
            : capacityScenario && !turnUsageScenario
              ? "x".repeat(70_000)
              : scenario === "large-current-input"
                ? "x".repeat(9_000)
                : "Continue work";
          // First establish the returning native thread: the current request must
          // not be charged as existing context on the subsequent handoff.
          if (returning) {
            if (scenario.includes("unsent")) yield* Ref.set(failStartOnce, true);
            yield* dispatch(
              2,
              turnUsageScenario ? "x".repeat(27_460) : "Establish target",
              CLAUDE_MODEL_SELECTION,
            );
            yield* wait(2);
            if (modelScenario && !turnUsageScenario) {
              const target = (yield* orchestrator.getThreadProjection(
                threadId,
              )).providerThreads.find(
                (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
              )!;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make("old-model-usage"),
                    type: "provider-thread.updated",
                    threadId,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...target,
                      contextUsage: {
                        usedTokens: 30_000,
                        maxTokens: 32_000,
                        autoCompactThreshold: 31_000,
                      },
                    },
                  },
                ],
              });
            }
            if (scenario.includes("legacy-replacement")) {
              const existing = yield* orchestrator.getThreadProjection(threadId);
              yield* eventSink.write({
                events: existing.attempts.map(
                  ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                    id: EventId.make(`legacy-attempt:${index}`),
                    type: "run-attempt.updated" as const,
                    threadId,
                    occurredAt: existing.thread.createdAt,
                    payload: legacy,
                  }),
                ),
              });
            }
            if (scenario.includes("telemetry")) {
              const target = (yield* orchestrator.getThreadProjection(
                threadId,
              )).providerThreads.find(
                (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
              )!;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make("compacted-context-usage"),
                    type: "provider-thread.updated",
                    threadId,
                    occurredAt: yield* DateTime.now,
                    payload: { ...target, contextUsage: { usedTokens: 100, maxTokens: 32_000 } },
                  },
                ],
              });
            }
            yield* dispatch(
              3,
              priorImages && !replaceNative
                ? "New source constraint " + "q".repeat(9_000)
                : "New source constraint",
              CODEX_MODEL_SELECTION,
            );
            yield* wait(3);
          }
          if (replaceNative) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("detach-for-native-replacement"),
              threadId,
              providerSessionId: target.providerSessionId!,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
          }
          if (scenario.includes("retry")) yield* Ref.set(failStartOnce, true);
          yield* dispatch(targetOrdinal, current, targetSelection);
          yield* wait(targetOrdinal);
          if (scenario.includes("retry")) {
            const failed = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(failed.runs.at(-1)?.status, "failed");
            const failedUsage = failed.providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!.contextUsage;
            if (reasoningScenario || scenario.includes("turn-usage")) {
              assert.deepEqual(failedUsage, { usedTokens: 37_321, maxTokens: 258_400 });
            } else {
              assert.deepEqual(failedUsage, { usedTokens: 30_000, maxTokens: 1_000_000 });
            }
            if (reasoningScenario) {
              const target = failed.providerThreads.find(
                (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
              )!;
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make("detach-before-reasoning-retry"),
                threadId,
                providerSessionId: target.providerSessionId!,
              });
              yield* worker.drain();
            }
            yield* dispatch(targetOrdinal + 1, current, targetSelection);
            yield* wait(targetOrdinal + 1);
          }
          if (reasoningScenario && replaceNative) {
            const replaced = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(
              replaced.runs.at(-1)?.status,
              scenario.includes("small") ? "failed" : "completed",
            );
            const target = replaced.providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            assert.isNull(target.contextUsage);
            assert.equal(yield* Ref.get(generation), 2);
            assert.equal(
              (yield* Ref.get(capturedTurns)).at(-1)!.driver,
              scenario.includes("small") ? CODEX_DRIVER : CLAUDE_DRIVER,
            );
            return;
          }
          if (replaceNative) {
            if (scenario.includes("legacy-replacement")) {
              const recovered = yield* orchestrator.getThreadProjection(threadId);
              const handoff = recovered.contextHandoffs.at(-1)!;
              const { history: _history, ...legacyHandoff } = handoff;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make("legacy-replacement-handoff"),
                    type: "context-handoff.updated",
                    threadId,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...legacyHandoff,
                      delivery: {
                        nativeThreadId: handoff.delivery!.nativeThreadId,
                        status: handoff.delivery!.status,
                        itemIds: [],
                      },
                    },
                  },
                ],
              });
            }
            yield* dispatch(
              targetOrdinal + 1,
              "Continue after native replacement",
              CLAUDE_MODEL_SELECTION,
            );
            yield* wait(targetOrdinal + 1);
            yield* dispatch(
              targetOrdinal + 2,
              "Another source constraint " + "q".repeat(9_000),
              CODEX_MODEL_SELECTION,
            );
            yield* wait(targetOrdinal + 2);
            yield* dispatch(targetOrdinal + 3, current, CLAUDE_MODEL_SELECTION);
            yield* wait(targetOrdinal + 3);
          }
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const last = projection.runs.at(-1)!;
          assert.equal(last.status, "completed");
          assert.isTrue(
            projection.checkpoints.some(
              (checkpoint) => checkpoint.id === last.checkpointId && checkpoint.runId === last.id,
            ),
            "the last run kept its checkpoint in a folder without Git",
          );
          if (priorImages) {
            const handoff = projection.contextHandoffs.at(-1)!;
            const context = scenario.endsWith("-native")
              ? yield* encodeJson(yield* Ref.get(injectedHistory))
              : (yield* Ref.get(capturedTurns)).at(-1)!.text;
            const shouldFit =
              turnUsageScenario ||
              scenario.startsWith("imported") ||
              scenario.includes("telemetry") ||
              scenario.includes("unsent") ||
              replaceNative;
            const sourceText =
              `${replaceNative ? "Another" : "New"} source constraint ` + "q".repeat(9_000);
            const sourceItem = projection.turnItems.find(
              (item) => item.type === "user_message" && item.text === sourceText,
            )!;
            assert.isDefined(sourceItem);
            if (shouldFit) {
              assert.include(context, sourceText);
              assert.include(
                projection.contextHandoffs
                  .filter(
                    (record) =>
                      record.targetRunId ===
                      (scenario.includes("retry")
                        ? projection.runs.find((run) => run.ordinal === targetOrdinal)!.id
                        : projection.runs.at(-1)!.id),
                  )
                  .flatMap((record) => record.delivery?.itemIds ?? []),
                sourceItem.id,
              );
            } else {
              // Too large for what is left of the window: it arrives shortened, not dropped.
              assert.notInclude(context, "q".repeat(9_000));
              assert.include(context, sourceText.slice(0, 40));
              assert.include(context, "characters cut]");
              assert.include(handoff.delivery!.itemIds, sourceItem.id);
              assert.notInclude(handoff.delivery!.omittedItemIds ?? [], sourceItem.id);
            }
            const latestRun = projection.runs.at(-1)!;
            const latestAttempt = projection.attempts.find(
              (attempt) => attempt.id === latestRun.activeAttemptId,
            )!;
            const target = projection.providerThreads.find(
              (thread) => thread.id === latestAttempt.providerThreadId,
            )!;
            assert.equal(latestAttempt.nativeThreadId, target.nativeThreadRef!.nativeId);
            if (turnUsageScenario) {
              if (replaceNative) assert.isNull(target.contextUsage);
              else
                assert.deepEqual(target.contextUsage, { usedTokens: 37_321, maxTokens: 258_400 });
              assert.lengthOf((yield* Ref.get(capturedTurns)).at(-1)!.attachments, 2);
            }
            if (replaceNative) assert.equal(yield* Ref.get(generation), 2);
            return;
          }
          const handoff = projection.contextHandoffs.at(-1)!;
          if (scenario.startsWith("screenshot")) {
            assert.deepEqual((yield* Ref.get(capturedTurns)).at(-1)!.attachments, screenshots);
          }
          if (scenario === "compact-fallback" || scenario === "compact-legacy") {
            if (scenario === "compact-legacy") {
              const { history: _history, ...legacyHandoff } = handoff;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make("legacy-handoff-shape"),
                    type: "context-handoff.updated",
                    threadId,
                    runId: handoff.targetRunId,
                    occurredAt: yield* DateTime.now,
                    payload: legacyHandoff,
                  },
                ],
              });
            }
            assert.isUndefined(handoff.delivery);
            yield* dispatch(3, "Continue after compact", CLAUDE_MODEL_SELECTION);
            yield* wait(3);
            assert.include(
              (yield* Ref.get(capturedTurns)).at(-1)!.text,
              "Original request with constraints",
            );
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.at(-1)?.delivery
                ?.status,
              "inline",
            );
          } else if (
            scenario === "delivery-write-failure" ||
            (scenario.startsWith("screenshot") && scenario.endsWith("fallback"))
          ) {
            assert.equal(
              handoff.delivery?.status,
              scenario.startsWith("screenshot") ? "inline" : "pending",
            );
            assert.include(
              (yield* Ref.get(capturedTurns)).at(-1)!.text,
              "Original request with constraints",
            );
          } else {
            assert.equal(handoff.delivery?.status, "injected");
            assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, current);
            assert.include(
              yield* encodeJson(yield* Ref.get(injectedHistory)),
              "Original request with constraints",
            );
          }
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `handoff-${scenario}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );
  it.live.each(["turn-start", "injection", "large-missed-request"] as const)(
    "recovers %s failure without duplicating history in the same native thread",
    (failure) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* handoffWorkspace;
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const failOnce = yield* Ref.make(true);
          const generation = yield* Ref.make(0);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilitiesV2,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: { 1: "Original partial work" },
              capturedTurns,
            }),
            makeTestAdapter({
              instanceId: CLAUDE_MODEL_SELECTION.instanceId,
              driver: CLAUDE_DRIVER,
              capabilities: ClaudeProviderCapabilitiesV2,
              modelSelection: CLAUDE_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              injectedHistory,
              nativeThreadGeneration: generation,
              getModelContextWindow: () => 32_000,
              ...(failure !== "injection"
                ? { failStartOnce: failOnce }
                : { failInjectionOnce: failOnce }),
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`retry:${ordinal}`),
                threadId,
                messageId: MessageId.make(`retry:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: "start_immediately" },
              });
            const wait = (ordinal: number, status: "failed" | "completed") =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
                Effect.andThen(
                  Effect.gen(function* () {
                    assert.equal(
                      (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
                      status,
                    );
                  }),
                ),
              );
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("retry:create"),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Handoff retry",
              modelSelection: CODEX_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
            yield* wait(1, "completed");
            yield* dispatch(
              2,
              failure === "large-missed-request" ? "x".repeat(7_000) : "First target request",
              CLAUDE_MODEL_SELECTION,
            );
            yield* wait(2, "failed");
            const failed = yield* orchestrator.getThreadProjection(threadId);
            const failedHandoff = failed.contextHandoffs.at(-1)!;
            assert.equal(
              failedHandoff.delivery?.status,
              failure !== "injection" ? "injected" : "pending",
            );
            const historyBeforeRetry = (yield* Ref.get(injectedHistory)).length;
            const retryText =
              failure === "large-missed-request" ? "y".repeat(10_000) : "Retry target request";
            yield* dispatch(3, retryText, CLAUDE_MODEL_SELECTION);
            yield* wait(3, "completed");
            const retried = yield* orchestrator.getThreadProjection(threadId);
            const lastTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.equal(lastTurn.text, retryText);
            if (failure !== "injection") {
              const delta = yield* encodeJson(
                (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
              );
              if (failure === "large-missed-request") {
                // The missed request does not fit beside the large retry: it arrives
                // shortened, with its item named, instead of being left out.
                assert.include(delta, "(1 shortened");
                assert.include(delta, "characters cut]");
                assert.notInclude(delta, "x".repeat(7_000));
                const missedRequest = retried.turnItems.find(
                  (item) => item.type === "user_message" && item.text === "x".repeat(7_000),
                )!;
                assert.include(delta, `item=${missedRequest.id}`);
                const delivery = retried.contextHandoffs.at(-1)!.delivery!;
                assert.include(delivery.itemIds, missedRequest.id);
                assert.notInclude(delivery.omittedItemIds ?? [], missedRequest.id);
              } else assert.include(delta, "First target request");
              assert.notInclude(delta, "Original request with constraints");
              assert.notInclude(delta, "Original partial work");
              assert.equal(yield* Ref.get(generation), 1);
            } else {
              assert.equal(yield* Ref.get(generation), 2);
              assert.notEqual(
                retried.contextHandoffs.at(-1)?.delivery?.nativeThreadId,
                failedHandoff.delivery?.nativeThreadId,
              );
              const newHistory = yield* encodeJson(
                (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
              );
              assert.include(newHistory, "Original request with constraints");
              assert.include(newHistory, "Original partial work");
              assert.notInclude(newHistory, "Retry target request");
            }
            const beforeFollowup = yield* Ref.get(injectedHistory);
            const followup = "z".repeat(6_000);
            yield* dispatch(4, followup, CLAUDE_MODEL_SELECTION);
            yield* wait(4, "completed");
            assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, followup);
            assert.deepEqual(yield* Ref.get(injectedHistory), beforeFollowup);
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.length,
              retried.contextHandoffs.length,
            );
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: `handoff-retry-${failure}`,
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live.each([
    ["refused its history", { code: "invalid_encrypted_content", message: "Refused." }, true],
    [
      "refused its history before an update",
      { code: "other", message: '{"error":{"code":"invalid_encrypted_content"}}' },
      true,
    ],
    ["failed in another way", { code: "other", message: "Something else broke." }, false],
    [
      "lost its connection while reporting an error",
      {
        code: "responseStreamDisconnected",
        message: "Connection reset while reporting invalid_encrypted_content.",
      },
      false,
    ],
    [
      "could not verify a login",
      { code: "other", message: "Encrypted content in the login response could not be verified." },
      false,
    ],
  ] as const)("a Codex chat after a turn that %s", ([name, failure, fresh]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* handoffWorkspace;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const generation = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "The release color is violet." },
            capturedTurns,
            nativeThreadGeneration: generation,
            failedRunOrdinals: new Set([2]),
            failure,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("refused:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: name,
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          for (const ordinal of [1, 2, 3, 4]) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`refused:${ordinal}`),
              threadId,
              messageId: MessageId.make(`refused:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${ordinal}`,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          }
          const { runs } = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            runs.map((run) => run.status),
            ["completed", "failed", "completed", "completed"],
          );
          const [first, second, third, fourth] = yield* Ref.get(capturedTurns);
          assert.equal(second!.nativeThreadId, first!.nativeThreadId);
          assert.equal(third!.nativeThreadId !== first!.nativeThreadId, fresh);
          assert.equal(third!.text.includes("The release color is violet."), fresh);
          assert.include(third!.text, "Request 3");
          // The fresh session is kept, and told the history once.
          assert.equal(fourth!.nativeThreadId, third!.nativeThreadId);
          assert.equal(fourth!.text, "Request 4");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `refused-history-${failure.code}-${fresh}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  it.live.each(["resume", "inline", "resume on switch", "follow-up on switch"] as const)(
    "recovers a dropped Codex prompt through %s",
    (recovery) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* handoffWorkspace;
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const switching = recovery.endsWith("on switch");
          const interrupted = new Set(switching ? [1] : [1, 2]);
          const registry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilitiesV2,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              ...(recovery === "resume" ? { injectedHistory } : {}),
              interruptedRunOrdinals: interrupted,
              droppedPromptRunOrdinals: interrupted,
            }),
            makeTestAdapter({
              instanceId: CLAUDE_MODEL_SELECTION.instanceId,
              driver: CLAUDE_DRIVER,
              capabilities: ClaudeProviderCapabilitiesV2,
              modelSelection: CLAUDE_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("codex-resume:create"),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Resume an undelivered prompt",
              modelSelection: CODEX_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            const attachment: ChatAttachment = {
              type: "image",
              id: "image",
              name: "example.png",
              mimeType: "image/png",
              sizeBytes: 64,
            };
            const original = "Use the attached image.";
            const send = (ordinal: number, text: string, source?: RunId) =>
              orchestrator
                .dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`codex-resume:${ordinal}`),
                  threadId,
                  messageId: MessageId.make(`codex-resume:${ordinal}`),
                  text,
                  attachments: ordinal === 1 ? [attachment] : [],
                  createdBy: "user",
                  creationSource: "web",
                  ...(switching && ordinal > 1 ? { modelSelection: CLAUDE_MODEL_SELECTION } : {}),
                  ...(source === undefined ? {} : { manualContinuationOfRunId: source }),
                  dispatchMode: { type: "start_immediately" },
                })
                .pipe(
                  Effect.andThen(
                    orchestrator.streamStoredEvents.pipe(
                      Stream.filter(
                        ({ event }) =>
                          event.type === "run.updated" &&
                          event.payload.ordinal === ordinal &&
                          event.payload.status ===
                            (interrupted.has(ordinal) ? "interrupted" : "completed"),
                      ),
                      Stream.runHead,
                    ),
                  ),
                );
            yield* send(1, original);
            const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
            const secondPrompt = "Follow a new direction.";
            if (switching) {
              const resume = recovery === "resume on switch";
              if (resume) yield* send(2, "Continue where you left off.", first.id);
              else yield* send(2, secondPrompt);
              const target = (yield* Ref.get(capturedTurns))[1]!;
              assert.equal(target.driver, CLAUDE_DRIVER);
              assert.equal(target.text.split(original).length - 1, 1, target.text);
              if (resume) {
                assert.equal(target.text, original);
                assert.deepEqual(target.attachments, [attachment]);
                assert.isEmpty((yield* orchestrator.getThreadProjection(threadId)).contextHandoffs);
              } else {
                assert.include(target.text, secondPrompt);
              }
              return;
            }
            if (recovery === "resume") yield* send(2, "Continue where you left off.", first.id);
            else yield* send(2, secondPrompt);
            const stopped = yield* orchestrator.getThreadProjection(threadId);
            const second = stopped.runs[1]!;
            if (recovery === "inline") assert.isUndefined(stopped.contextHandoffs[0]?.delivery);
            yield* send(3, "Continue where you left off.", second.id);
            yield* send(4, "New follow-up.");
            const turns = yield* Ref.get(capturedTurns);
            if (recovery === "resume") {
              assert.deepEqual(
                turns.map(({ text, attachments }) => [text, attachments]),
                [
                  [original, [attachment]],
                  [original, [attachment]],
                  [original, [attachment]],
                  ["New follow-up.", []],
                ],
              );
            } else {
              for (const turn of turns.slice(1, 3)) {
                assert.include(turn.text, original);
                assert.include(turn.text, secondPrompt);
              }
              assert.equal(turns[3]?.text, "New follow-up.");
            }
            assert.lengthOf(new Set(turns.map(({ nativeThreadId }) => nativeThreadId)), 1);
            assert.deepEqual(yield* Ref.get(injectedHistory), []);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "codex-resume-dropped-prompt",
                  runtimePolicyOverride: { cwd },
                },
                registry,
              ),
            ),
          );
        }),
      ),
  );

  it.live("keeps a native session whose stored prose is far below an unreported window", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* handoffWorkspace;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const generation = yield* Ref.make(0);
        // About 112 KB of ordinary English is about 25k tokens: a quarter of a 128k window.
        const prose = "The quick brown fox jumps over the lazy dog. ".repeat(2_500);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "Source work" },
            capturedTurns,
          }),
          // No window and no usage, like an ACP registry agent that sends no usage_update.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 1: prose },
            capturedTurns,
            nativeThreadGeneration: generation,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`headroom:${ordinal}`),
              threadId,
              messageId: MessageId.make(`headroom:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
          const wait = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("headroom:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Handoff estimate headroom",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* dispatch(1, "Write the long report", CLAUDE_MODEL_SELECTION);
          yield* wait(1);
          yield* dispatch(2, "Continue elsewhere", CODEX_MODEL_SELECTION);
          yield* wait(2);
          yield* dispatch(3, "Back to the first provider", CLAUDE_MODEL_SELECTION);
          yield* wait(3);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "completed",
          );
          // A second generation means T3 discarded the native session as full.
          assert.equal(yield* Ref.get(generation), 1);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "handoff-estimate-headroom",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  it.live.each(["native", "legacy", "rewound ACP", "legacy rewound ACP"] as const)(
    "starts a replacement native thread as new after recovery with %s attempts",
    (attempts) =>
      Effect.scoped(
        Effect.gen(function* () {
          const rewound = attempts.endsWith("rewound ACP");
          const legacy = attempts.startsWith("legacy");
          const selection = rewound ? GROK_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
          const cwd = yield* handoffWorkspace;
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const failResumeOnce = yield* Ref.make(false);
          const generation = yield* Ref.make(0);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: selection.instanceId,
              driver: rewound ? GROK_DRIVER : CLAUDE_DRIVER,
              capabilities: rewound ? AcpProviderCapabilitiesV2 : ClaudeProviderCapabilitiesV2,
              modelSelection: selection,
              responseByRunOrdinal: {},
              capturedTurns,
              failResumeOnce,
              nativeThreadGeneration: generation,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const runToCompletion = Effect.fn("runToCompletion")(function* (ordinal: number) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`resume-fallback:${ordinal}`),
                threadId,
                messageId: MessageId.make(`resume-fallback:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text: `Request ${ordinal}`,
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
              );
              yield* worker.drain();
              assert.equal(
                (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
                "completed",
              );
            });
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("resume-fallback:create"),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Resume fallback",
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* runToCompletion(1);
            yield* runToCompletion(2);
            const beforeRollback = yield* orchestrator.getThreadProjection(threadId);
            const removed = beforeRollback.runs[1]!;
            const retained = beforeRollback.runs[0]!;
            const now = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("resume-fallback:search"),
                  type: "turn-item.updated",
                  threadId,
                  runId: retained.id,
                  occurredAt: now,
                  payload: {
                    type: "web_search",
                    id: TurnItemId.make("resume-fallback:search"),
                    threadId,
                    runId: retained.id,
                    nodeId: retained.rootNodeId,
                    providerThreadId: retained.providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 100,
                    status: "completed",
                    title: null,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    patterns: ["retained search query"],
                  },
                },
                {
                  id: EventId.make("resume-fallback:rollback"),
                  type: "run.updated",
                  threadId,
                  runId: removed.id,
                  occurredAt: yield* DateTime.now,
                  payload: { ...removed, status: "rolled_back" },
                },
              ],
            });
            // A detached session resumes on the next turn, as after a restart.
            const providerThread = (yield* orchestrator.getThreadProjection(
              threadId,
            )).providerThreads.at(0);
            if (providerThread === undefined || providerThread.providerSessionId === null) {
              return yield* Effect.die("Expected a provider session after the first turn.");
            }
            if (rewound) {
              // ACP cannot truncate. Its rollback binds an empty conversation to the same row.
              yield* (yield* EventSink.EventSinkV2).write({
                events: [
                  {
                    id: EventId.make("resume-fallback:fresh-after-rollback"),
                    type: "provider-thread.updated",
                    threadId,
                    occurredAt: now,
                    payload: {
                      ...providerThread,
                      nativeThreadRef: {
                        driver: GROK_DRIVER,
                        nativeId: "rewound",
                        strength: "strong",
                      },
                      contextUsage: null,
                      lastRunOrdinal: 1,
                    },
                  },
                ],
              });
            }
            if (!rewound || legacy)
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make("resume-fallback:detach"),
                threadId,
                providerSessionId: providerThread.providerSessionId,
              });
            yield* worker.drain();
            if (legacy) {
              // Attempts persisted before native identity existed carry no native id.
              const existing = yield* orchestrator.getThreadProjection(threadId);
              yield* (yield* EventSink.EventSinkV2).write({
                events: existing.attempts.map(
                  ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                    id: EventId.make(`resume-fallback-legacy-attempt:${index}`),
                    type: "run-attempt.updated" as const,
                    threadId,
                    occurredAt: existing.thread.createdAt,
                    payload: legacy,
                  }),
                ),
              });
            }
            yield* Ref.set(failResumeOnce, !rewound);
            yield* runToCompletion(3);
            yield* runToCompletion(4);

            const turns = yield* Ref.get(capturedTurns);
            assert.equal(turns.length, 4);
            const recovery = (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.at(
              -1,
            );
            assert.deepEqual(recovery?.coveredRunOrdinals, { from: 1, to: 1 });
            assert.include(turns[2]!.text, "Request 1");
            assert.notInclude(turns[2]!.text, "Request 2");
            assert.include(turns[2]!.text, "retained search query");
            assert.equal(yield* Ref.get(generation), rewound ? 1 : 2);
            if (rewound) assert.equal(turns[2]?.nativeThreadId, "rewound");
            assert.equal(turns[3]?.text, "Request 4");
            // The fallback binds a new native thread to a provider thread that
            // already has a turn, so the provider must not resume it.
            assert.notEqual(turns[2]?.nativeThreadId, turns[0]?.nativeThreadId);
            assert.isAbove(turns[2]?.providerTurnOrdinal ?? 0, 1);
            assert.isFalse(turns[2]?.nativeThreadHasTurns);
            assert.equal(turns[3]?.nativeThreadId, turns[2]?.nativeThreadId);
            assert.isTrue(turns[3]?.nativeThreadHasTurns);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "resume-fallback-native-turns",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live.each([
    ["Claude background work", { cause: new ClaudeBackgroundWorkBlocksQueryReplacementError() }],
    ["an explicit adapter refusal", { refusedBeforePrompt: true }],
  ] as const)("keeps the native session after turns refused for %s", ([, reason]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* handoffWorkspace;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const refuseStarts = yield* Ref.make(0);
        const generation = yield* Ref.make(0);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            refuseStarts: { remaining: refuseStarts, reason },
            nativeThreadGeneration: generation,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const run = Effect.fn("run")(function* (ordinal: number) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`refused-start:${ordinal}`),
              threadId,
              messageId: MessageId.make(`refused-start:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${ordinal}`,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status;
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("refused-start:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Refused start",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          assert.equal(yield* run(1), "completed");
          // Run 3 carries run 2's missed request as a handoff and is refused too.
          yield* Ref.set(refuseStarts, 2);
          assert.equal(yield* run(2), "failed");
          assert.equal(yield* run(3), "failed");
          assert.equal(yield* run(4), "completed");

          const turns = yield* Ref.get(capturedTurns);
          assert.equal(turns.length, 2);
          // Nothing reached the provider, so the next turn continues the same
          // native session instead of replacing it with a summary.
          assert.equal(yield* Ref.get(generation), 1);
          assert.equal(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
          assert.include(turns[1]?.text, "Request 2");
          assert.include(turns[1]?.text, "Request 3");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "refused-start-keeps-native",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }),
    ),
  );

  it.live.each([
    ["keeps the native session when no prompt had gone out", false],
    ["replaces the native session when the prompt may have arrived", true],
  ] as const)("Stop while the program is starting %s", ([, promptOffered]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* handoffWorkspace;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const reached = yield* Queue.unbounded<number>();
        const generation = yield* Ref.make(0);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            hangingStarts: { runOrdinals: new Set([2, 3]), promptOffered, reached },
            nativeThreadGeneration: generation,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (ordinal: number) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`stopped-start:${ordinal}`),
              threadId,
              messageId: MessageId.make(`stopped-start:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${ordinal}`,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
          const settled = Effect.fn("settled")(function* (ordinal: number, status: string) {
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  event.payload.status === status,
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          });
          const stopDuringStart = Effect.fn("stopDuringStart")(function* (ordinal: number) {
            yield* send(ordinal);
            assert.equal(yield* Queue.take(reached), ordinal);
            const { runs } = yield* orchestrator.getThreadProjection(threadId);
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make(`stopped-start:stop:${ordinal}`),
              threadId,
              runId: runs.at(-1)!.id,
            });
            yield* settled(ordinal, "interrupted");
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("stopped-start:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Stopped start",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* send(1);
          yield* settled(1, "completed");
          // Run 3 carries run 2's missed request as a handoff and is stopped too.
          yield* stopDuringStart(2);
          yield* stopDuringStart(3);
          yield* send(4);
          yield* settled(4, "completed");

          const turns = yield* Ref.get(capturedTurns);
          assert.equal(turns.length, 2);
          assert.equal(yield* Ref.get(generation), promptOffered ? 2 : 1);
          assert.equal(turns[1]?.nativeThreadId === turns[0]?.nativeThreadId, !promptOffered);
          assert.include(turns[1]?.text, "Request 2");
          assert.include(turns[1]?.text, "Request 3");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "stopped-start",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }),
    ),
  );

  it.live.each([
    "live",
    "released",
    "queued",
    "reusable after release",
    "reusable queued",
  ] as const)("recovers a broken native history only once (%s)", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const invalidated = !scenario.startsWith("reusable");
        const queued = scenario.endsWith("queued");
        const cwd = yield* handoffWorkspace;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const runtimeStarts = yield* Ref.make<ReadonlyArray<string>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: GROK_MODEL_SELECTION.instanceId,
            driver: GROK_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            modelSelection: GROK_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "The agreed colour is red" },
            capturedTurns,
            runtimeStarts,
            stickyNativeThread: true,
            nativeThreadGeneration: yield* Ref.make(0),
            failedRunOrdinals: new Set([2]),
            brokenRunOrdinals: new Set([2]),
            invalidated,
            ...(queued
              ? { holdRunOrdinal: 2, holdFirstTurn: started, releaseFirstTurn: release }
              : {}),
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (ordinal: number, queue = false) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`broken-history:${ordinal}`),
              threadId,
              messageId: MessageId.make(`broken-history:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${ordinal}`,
              attachments: [],
              modelSelection: GROK_MODEL_SELECTION,
              dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
            });
          const wait = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("broken-history:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Broken history",
            modelSelection: GROK_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* send(1);
          yield* wait(1);
          yield* send(2);
          if (queued) {
            yield* Deferred.await(started);
            yield* send(3, true);
            yield* Deferred.succeed(release, undefined);
            yield* wait(2);
            // A provider failure holds the queue until the user resumes it.
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("broken-history:resume"),
              threadId,
            });
          } else {
            yield* wait(2);
            const broken = (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!;
            assert.equal(broken.status, "error");
            if (scenario === "released" || !invalidated) {
              const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
              yield* sessions.release({
                providerSessionId: broken.providerSessionId!,
                reason: "manual_shutdown",
              });
            }
            yield* send(3);
          }
          yield* wait(3);
          yield* send(4);
          yield* wait(4);
          const turns = yield* Ref.get(capturedTurns);
          assert.equal(turns.length, 4);
          const recovered = turns[2]!;
          assert.equal(recovered.providerThreadId, turns[0]?.providerThreadId);
          if (!invalidated) {
            // A broken transport alone does not invalidate the native conversation.
            assert.equal(recovered.nativeThreadId, turns[0]?.nativeThreadId);
            assert.deepEqual(
              yield* Ref.get(runtimeStarts),
              queued ? ["new"] : ["new", turns[0]!.nativeThreadId!],
            );
            return;
          }
          assert.notEqual(recovered.nativeThreadId, turns[0]?.nativeThreadId);
          assert.include(recovered.text, "The agreed colour is red");
          assert.include(recovered.text, "Request 3");
          assert.equal(turns[3]?.nativeThreadId, recovered.nativeThreadId);
          assert.equal(turns[3]?.text, "Request 4");
          assert.deepEqual(yield* Ref.get(runtimeStarts), ["new", "new"]);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "broken-native-history",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }),
    ),
  );

  const AGY_MODEL_SELECTION = {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-test",
  } satisfies ModelSelection;
  const AGY_MEDIA_WARNING =
    "\n⚠ agent executor error: generating and executing: resolving message[205] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824\n";

  // A build before this one recorded agy's media-limit stop as a completed reply. Only the
  // user's own next message leaves that session; nothing else is sent for the chat.
  it.live.each([
    { scenario: "the user's next message", reply: AGY_MEDIA_WARNING, fresh: true },
    { scenario: "a quoted warning", reply: `agy said "${AGY_MEDIA_WARNING.trim()}"`, fresh: false },
    { scenario: "another agent's message", reply: AGY_MEDIA_WARNING, fresh: false },
  ] as const)(
    "starts a fresh Antigravity session after a media-limit reply only for $scenario",
    ({ scenario, reply, fresh }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* handoffWorkspace;
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const registry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: AGY_MODEL_SELECTION.instanceId,
              driver: ProviderDriverKind.make("antigravity"),
              capabilities: AcpProviderCapabilitiesV2,
              modelSelection: AGY_MODEL_SELECTION,
              responseByRunOrdinal: { 1: "The agreed colour is red", 2: reply },
              capturedTurns,
              nativeThreadGeneration: yield* Ref.make(0),
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const send = (ordinal: number, fromUser = true) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`agy-media:${ordinal}`),
                threadId,
                messageId: MessageId.make(`agy-media:${ordinal}`),
                createdBy: fromUser ? "user" : "agent",
                creationSource: fromUser ? "web" : "mcp",
                text: `Request ${ordinal}`,
                attachments: [],
                modelSelection: AGY_MODEL_SELECTION,
                dispatchMode: { type: "start_immediately" },
              });
            const wait = (ordinal: number) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              );
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("agy-media:create"),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Media limit",
              modelSelection: AGY_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            for (const ordinal of [1, 2]) {
              yield* send(ordinal);
              yield* wait(ordinal);
            }
            const stuck = yield* orchestrator.getThreadProjection(threadId);
            // Recorded as a finished reply, with nothing sent on the chat's behalf.
            assert.deepEqual(
              stuck.runs.map((run) => run.status),
              ["completed", "completed"],
            );
            yield* send(3, scenario !== "another agent's message");
            yield* wait(3);
            yield* send(4);
            yield* wait(4);
            const turns = yield* Ref.get(capturedTurns);
            assert.equal(turns.length, 4);
            const [first, , third, fourth] = turns;
            assert.equal(third?.providerThreadId, first?.providerThreadId);
            if (!fresh) {
              assert.equal(third?.nativeThreadId, first?.nativeThreadId);
              assert.equal(third?.text, "Request 3");
              return;
            }
            assert.notEqual(third?.nativeThreadId, first?.nativeThreadId);
            // The fresh session carries the chat's history and the user's request, once.
            assert.include(third?.text, "The agreed colour is red");
            assert.include(third?.text, "Request 3");
            assert.equal(fourth?.nativeThreadId, third?.nativeThreadId);
            assert.equal(fourth?.text, "Request 4");
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "agy-media-limit",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                registry,
              ),
            ),
          );
        }),
      ),
  );

  it.live.each([
    "a failed start",
    "work on another provider",
    "a short handoff with measured headroom",
    "rewinding the full turn",
    "a terminal excerpt on return",
  ] as const)("continues on Codex with a nearly full native session after %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* handoffWorkspace;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failStartOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failStartOnce,
            nativeThreadGeneration: generation,
            // Leave under 16k for a full session, or just enough that only the terminal
            // excerpt tips it over. A measured 109k of headroom should keep the session.
            tokenUsageByRunOrdinal: {
              1: {
                usedTokens:
                  scenario === "rewinding the full turn"
                    ? 20_000
                    : scenario === "a terminal excerpt on return"
                      ? 452_000
                      : scenario === "a short handoff with measured headroom"
                        ? 365_671
                        : 460_000,
                maxTokens: 475_000,
              },
              2: { usedTokens: 460_000, maxTokens: 475_000 },
              3: { usedTokens: 40_000, maxTokens: 475_000 },
            },
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "Review from Claude" },
            capturedTurns,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const run = Effect.fn("run")(function* (
            ordinal: number,
            selection = CODEX_MODEL_SELECTION,
          ) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`failed-start-full:${ordinal}`),
              threadId,
              messageId: MessageId.make(`failed-start-full:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              ...(scenario === "a terminal excerpt on return" && ordinal === 3
                ? {
                    text: "Request 3 [Terminal](t3-context://v1/terminal/ctx_log)",
                    context: {
                      version: 1 as const,
                      records: [
                        {
                          version: 1 as const,
                          kind: "terminal" as const,
                          contextId: ComposerContextId.make("ctx_log"),
                          label: "Terminal",
                          terminalId: "term",
                          terminalLabel: "Terminal",
                          lineStart: 1,
                          lineEnd: 1,
                          text: "trace-entry ".repeat(1_000),
                        },
                      ],
                    },
                  }
                : { text: `Request ${ordinal}` }),
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1);
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("failed-start-full:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Failed start in a full session",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          assert.equal((yield* run(1))?.status, "completed");
          if (scenario === "rewinding the full turn") {
            const removed = (yield* run(2))!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("full-native:rewind"),
                  type: "run.updated",
                  threadId,
                  runId: removed.id,
                  occurredAt: yield* DateTime.now,
                  payload: { ...removed, status: "rolled_back" },
                },
              ],
            });
            assert.equal((yield* run(3, CLAUDE_MODEL_SELECTION))?.status, "completed");
            assert.equal((yield* run(4))?.status, "completed");
            const turns = yield* Ref.get(capturedTurns);
            assert.equal(turns[3]!.nativeThreadId, turns[0]!.nativeThreadId);
            assert.include(turns[3]!.text, "Request 3");
            assert.notInclude(turns[3]!.text, "Request 2");
            return;
          }
          if (
            scenario === "work on another provider" ||
            scenario === "a short handoff with measured headroom" ||
            scenario === "a terminal excerpt on return"
          ) {
            assert.equal((yield* run(2, CLAUDE_MODEL_SELECTION))?.status, "completed");
            assert.equal((yield* run(3))?.status, "completed");
            assert.equal((yield* run(4))?.status, "completed");
            const turns = yield* Ref.get(capturedTurns);
            if (scenario === "a short handoff with measured headroom") {
              assert.equal(yield* Ref.get(generation), 1);
              assert.equal(turns[2]!.nativeThreadId, turns[0]!.nativeThreadId);
              assert.notInclude(turns[2]!.text, "Request 1");
            } else {
              assert.equal(yield* Ref.get(generation), 2);
              assert.notEqual(turns[2]!.nativeThreadId, turns[0]!.nativeThreadId);
              assert.include(turns[2]!.text, "Request 1");
            }
            assert.include(turns[2]!.text, "Review from Claude");
            if (scenario === "a terminal excerpt on return")
              assert.include(turns[2]!.text, "trace-entry");
            assert.equal(turns[3]!.text, "Request 4");
            return;
          }
          // A detached session resumes on the next turn, as after a restart.
          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]?.providerSessionId;
          if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("failed-start-full:detach"),
            threadId,
            providerSessionId,
          });
          yield* worker.drain();
          yield* Ref.set(failStartOnce, true);
          assert.equal((yield* run(2))?.status, "failed");
          // The next message resumes the same native session. Replaying run 2
          // does not fit beside the full transcript, so it waits instead of
          // failing this run and, through it, every later one.
          assert.equal((yield* run(3))?.status, "completed");
          // Once the provider has compacted, the missed request is replayed once.
          assert.equal((yield* run(4))?.status, "completed");
          assert.equal((yield* run(5))?.status, "completed");

          const turns = yield* Ref.get(capturedTurns);
          assert.deepEqual(
            turns.map((turn) => turn.nativeThreadId),
            turns.map(() => turns[0]?.nativeThreadId),
          );
          assert.equal(yield* Ref.get(generation), 1);
          assert.equal(turns[1]?.text, "Request 3");
          assert.include(turns[2]?.text, "Request 2");
          assert.include(turns[2]?.text, "Request 4");
          assert.equal(turns[3]?.text, "Request 5");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "failed-start-full-native",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }),
    ),
  );

  it.live.each(
    (
      [
        { status: "failed", queued: false, returning: false, native: false },
        { status: "failed", queued: false, returning: true, native: true },
        { status: "failed", queued: true, returning: false, native: true },
        { status: "interrupted", queued: false, returning: true, native: false },
        { status: "interrupted", queued: true, returning: false, native: false },
        { status: "interrupted", queued: true, returning: true, native: true },
      ] as const
    ).map(
      ({ status, queued, returning, native }) =>
        [
          `${status} context ${queued ? "through the queue" : "immediately"} to ${returning ? "a returning" : "a new"} provider via ${native ? "native history" : "text"}`,
          { status, queued, returning, native },
        ] as const,
    ),
  )("hands off %s", ([, { status, queued, returning, native }]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* handoffWorkspace;
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const sourceOrdinal = returning ? 2 : 1;
        const sourceSelection = returning ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
        const targetSelection = returning ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
        const originalPrompt = "Keep the release marker violet and preserve the existing API.";
        const partialResponse = "I checked the API and found the release configuration.";
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
          (
            [
              [CODEX_MODEL_SELECTION, CODEX_DRIVER, CodexProviderCapabilitiesV2],
              [CLAUDE_MODEL_SELECTION, CLAUDE_DRIVER, ClaudeProviderCapabilitiesV2],
            ] as const
          ).map(([modelSelection, driver, capabilities]) =>
            makeTestAdapter({
              instanceId: modelSelection.instanceId,
              driver,
              capabilities,
              modelSelection,
              responseByRunOrdinal: { [sourceOrdinal]: partialResponse },
              capturedTurns,
              ...(native && modelSelection.instanceId === targetSelection.instanceId
                ? { injectedHistory }
                : {}),
              ...(modelSelection.instanceId === sourceSelection.instanceId
                ? {
                    failedRunOrdinals: new Set(status === "failed" ? [sourceOrdinal] : []),
                    interruptedRunOrdinals: new Set(
                      status === "interrupted" ? [sourceOrdinal] : [],
                    ),
                    holdRunOrdinal: sourceOrdinal,
                    holdFirstTurn: started,
                    releaseFirstTurn: release,
                  }
                : {}),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const waitForRun = (
            ordinal: number,
            expectedStatus: "completed" | "failed" | "interrupted",
          ) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.threadId === threadId &&
                  event.payload.ordinal === ordinal &&
                  event.payload.status === expectedStatus,
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          const dispatch = (
            key: string,
            text: string,
            modelSelection: ModelSelection,
            queue = false,
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:handoff:${key}`),
              threadId,
              messageId: MessageId.make(`message:handoff:${key}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("command:handoff:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Interrupted provider handoff",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          if (returning) {
            yield* dispatch("initial", "Earlier successful request.", CODEX_MODEL_SELECTION);
            yield* waitForRun(1, "completed");
          }
          yield* dispatch("source", originalPrompt, sourceSelection);
          yield* Deferred.await(started);
          if (queued) {
            yield* dispatch("target", "Continue", targetSelection, true);
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "queued",
            );
          }
          yield* Deferred.succeed(release, undefined);
          yield* waitForRun(sourceOrdinal, status);
          if (!queued) {
            yield* dispatch("target", "Continue", targetSelection);
          }
          yield* waitForRun(sourceOrdinal + 1, "completed");
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const targetRun = projection.runs.at(-1)!;
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.id === targetRun.contextHandoffId,
          );
          assert.isDefined(handoff);
          assert.equal(
            handoff?.strategy,
            returning ? "delta_since_target_last_seen" : "full_thread_summary",
          );
          assert.deepEqual(handoff?.coveredRunOrdinals, {
            from: sourceOrdinal,
            to: sourceOrdinal,
          });
          const delivered = (yield* Ref.get(capturedTurns)).at(-1)!;
          const history = yield* Ref.get(injectedHistory);
          const deliveredHistory = native ? yield* encodeJson(history) : delivered.text;
          assert.include(deliveredHistory, originalPrompt);
          assert.include(deliveredHistory, partialResponse);
          assert.include(deliveredHistory, `run-status=${status}`);
          if (native) {
            assert.equal(delivered.text, "Continue");
            assert.notInclude(deliveredHistory, '"text":"Continue"');
            assert.include(deliveredHistory, '"role":"assistant"');
            assert.include(deliveredHistory, '"role":"user"');
            assert.equal(handoff?.delivery?.status, "injected");
          } else {
            assert.include(delivered.text, "User message:\nContinue");
            assert.equal(handoff?.delivery?.status, "inline");
          }
          assert.notInclude(deliveredHistory, "Earlier successful request.");
          // The returning source already has its own failed/interrupted native turn.
          yield* dispatch("back", "Finish the remaining work", sourceSelection);
          yield* waitForRun(sourceOrdinal + 2, "completed");
          const back = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.notInclude(back.text, originalPrompt);
          assert.notInclude(back.text, partialResponse);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `handoff-${status}-${queued}-${returning}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  it.live.each([
    {
      name: "the first message after a switch",
      sent: [CODEX_MODEL_SELECTION, CLAUDE_MODEL_SELECTION],
      undo: [2],
      rewound: [[CLAUDE_DRIVER, 0]],
      next: CLAUDE_MODEL_SELECTION,
      knows: [1],
    },
    {
      name: "the first message after a switch that injected the history",
      sent: [CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION],
      undo: [2],
      injects: true,
      rewound: [[CODEX_DRIVER, 0]],
      next: CODEX_MODEL_SELECTION,
      knows: [1],
    },
    {
      name: "a message that injected the history, when the agent went on in a copy of its session",
      sent: [CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION, CODEX_MODEL_SELECTION],
      undo: [2],
      injects: true,
      copied: true,
      rewound: [[CODEX_DRIVER, 0]],
      next: CODEX_MODEL_SELECTION,
      knows: [1],
    },
    {
      name: "a message from before two switches",
      sent: [CODEX_MODEL_SELECTION, CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION],
      undo: [2],
      rewound: [
        [CODEX_DRIVER, 1],
        [CLAUDE_DRIVER, 0],
      ],
      next: CODEX_MODEL_SELECTION,
      // Codex still has its own first turn.
      knows: [],
    },
    {
      name: "a message from before two switches when the agent in between can't be rewound",
      sent: [CODEX_MODEL_SELECTION, CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION],
      undo: [2],
      stuck: CLAUDE_DRIVER,
      rewound: [[CODEX_DRIVER, 1]],
      next: CODEX_MODEL_SELECTION,
      knows: [],
    },
    {
      name: "one message after the other, back over a switch",
      sent: [CODEX_MODEL_SELECTION, CODEX_MODEL_SELECTION, CLAUDE_MODEL_SELECTION],
      undo: [3, 2],
      rewound: [
        [CLAUDE_DRIVER, 0],
        [CODEX_DRIVER, 1],
      ],
      next: CLAUDE_MODEL_SELECTION,
      knows: [1],
    },
  ])("undoes $name", ({ name, sent, undo, stuck, injects = false, copied, rewound, next, knows }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const cwd = yield* checkpointWorkspace("undo-over-a-switch");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const rollbacks = yield* Ref.make<
          ReadonlyArray<readonly [ProviderDriverKind, number, boolean]>
        >([]);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
          (
            [
              [CODEX_MODEL_SELECTION, CODEX_DRIVER, CodexProviderCapabilitiesV2],
              [CLAUDE_MODEL_SELECTION, CLAUDE_DRIVER, ClaudeProviderCapabilitiesV2],
            ] as const
          ).map(([modelSelection, driver, capabilities]) =>
            makeTestAdapter({
              instanceId: modelSelection.instanceId,
              driver,
              capabilities,
              modelSelection,
              responseByRunOrdinal: {},
              capturedTurns,
              ...(driver === stuck ? {} : { rollbacks }),
              ...(injects && driver === CODEX_DRIVER ? { injectedHistory } : {}),
              ...(copied === true ? { resumeAs: "own-copy" } : {}),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = Effect.fnUntraced(function* (ordinal: number, selection: ModelSelection) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:undo-switch:${ordinal}`),
              threadId,
              messageId: MessageId.make(`message:undo-switch:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${ordinal}`,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  event.payload.status === "completed",
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("command:undo-switch:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: name,
            modelSelection: sent[0]!,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          for (const [index, selection] of sent.entries()) {
            if (copied === true && index === 2) {
              const { providerSessions } = yield* orchestrator.getThreadProjection(threadId);
              for (const session of providerSessions)
                yield* orchestrator.dispatch({
                  type: "provider-session.detach",
                  commandId: CommandId.make(`command:undo-switch:detach:${session.id}`),
                  threadId,
                  providerSessionId: session.id,
                  reason: "client-requested",
                });
              yield* worker.drain();
            }
            yield* send(index + 1, selection);
          }
          for (const ordinal of undo) {
            const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
            const target = checkpoints.find(
              (checkpoint) => (checkpoint.appRunOrdinal ?? 0) === ordinal - 1,
            )!;
            yield* orchestrator.dispatch({
              type: "checkpoint.rollback",
              commandId: CommandId.make(`command:undo-switch:undo-${ordinal}`),
              threadId,
              scopeId: target.scopeId,
              checkpointId: target.id,
              restoreFiles: false,
            });
            yield* worker.drain();
            yield* waitForUndo(threadId, ordinal - 1);
          }
          const undone = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(undone.thread.rollbackFailure ?? null);
          assert.deepEqual(
            undone.runs.map((run) => run.status),
            sent.map((_, index) =>
              index + 1 < Math.min(...undo) ? ("completed" as const) : ("rolled_back" as const),
            ),
          );
          assert.sameMembers(
            (yield* Ref.get(rollbacks)).map((rewind) => rewind.join()),
            rewound.map(([driver, kept]) => [driver, kept, injects].join()),
          );

          const injectedBefore = (yield* Ref.get(injectedHistory)).length;
          yield* send(sent.length + 1, next);
          const text = [
            yield* encodeJson((yield* Ref.get(injectedHistory)).slice(injectedBefore)),
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
          ].join("\n");
          for (const [index] of sent.entries()) {
            const known = knows.some((ordinal) => ordinal === index + 1);
            assert.lengthOf(text.split(`Request ${index + 1}`), known ? 2 : 1, text);
          }
          assert.include(text, `Request ${sent.length + 1}`);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "undo-over-a-switch",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  it.live("checks the queued provider's capability while the current provider stays running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const scenario of [
          { activeSupportsQueue: false, selectedSupportsQueue: true },
          { activeSupportsQueue: true, selectedSupportsQueue: false },
        ]) {
          const key = `active-${scenario.activeSupportsQueue}-selected-${scenario.selectedSupportsQueue}`;
          const cwd = yield* checkpointWorkspace(`queued-capability-${key}`);
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const started = yield* Deferred.make<void>();
          const scenarioThreadId = ThreadId.make(`thread:queued-capability:${key}`);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                turns: {
                  ...CodexProviderCapabilitiesV2.turns,
                  supportsQueuedMessages: scenario.activeSupportsQueue,
                },
              },
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              holdFirstTurn: started,
            }),
            makeTestAdapter({
              instanceId: CLAUDE_MODEL_SELECTION.instanceId,
              driver: CLAUDE_DRIVER,
              capabilities: {
                ...ClaudeProviderCapabilitiesV2,
                turns: {
                  ...ClaudeProviderCapabilitiesV2.turns,
                  supportsQueuedMessages: scenario.selectedSupportsQueue,
                },
              },
              modelSelection: CLAUDE_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:queued-capability:create:${key}`),
              threadId: scenarioThreadId,
              projectId: ProjectId.make(`project:queued-capability:${key}`),
              title: "Queued capability",
              modelSelection: CODEX_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:queued-capability:first:${key}`),
              threadId: scenarioThreadId,
              messageId: MessageId.make(`message:queued-capability:first:${key}`),
              text: "Current Codex turn",
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* Deferred.await(started);
            yield* worker.drain();
            const queue = orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:queued-capability:claude:${key}`),
              threadId: scenarioThreadId,
              messageId: MessageId.make(`message:queued-capability:claude:${key}`),
              text: "Queued Claude turn",
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "queue_after_active" },
            });
            if (scenario.selectedSupportsQueue) {
              yield* queue;
            } else {
              const error = yield* queue.pipe(Effect.flip);
              assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
              assert.instanceOf(error.cause, CommandPolicyCapabilityUnsupportedError);
              assert.equal(error.cause.capability, "queued_messages");
            }
            const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
            assert.deepEqual(
              projection.runs.map((run) => run.status),
              scenario.selectedSupportsQueue ? ["running", "queued"] : ["running"],
            );
            assert.deepEqual(projection.thread.modelSelection, CODEX_MODEL_SELECTION);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: `queued-capability-${key}`,
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }
      }),
    ),
  );

  // Steering never interrupts on its own; switching provider mid-turn hands
  // context over only when the user explicitly restarts the active turn.
  it.live("hands completed Grok restart context to earlier queued Codex and later Claude", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("queued-steer-provider-switch");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "Codex queued response" },
            capturedTurns,
            holdFirstTurn: started,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 3: "Claude queued response" },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: GROK_MODEL_SELECTION.instanceId,
            driver: GROK_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            modelSelection: GROK_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Grok steered response" },
            capturedTurns,
          }),
        ]);
        const queuedThreadId = ThreadId.make("thread:queued-steer-provider-switch");
        const projection = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const dispatch = (
            key: string,
            modelSelection: ModelSelection,
            dispatchMode: Extract<
              OrchestrationV2Command,
              { readonly type: "message.dispatch" }
            >["dispatchMode"],
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:queued-steer-provider-switch:${key}`),
              threadId: queuedThreadId,
              messageId: MessageId.make(`message:queued-steer-provider-switch:${key}`),
              text: `Prompt ${key}`,
              attachments: [],
              modelSelection,
              dispatchMode,
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-steer-provider-switch:create"),
            threadId: queuedThreadId,
            projectId: ProjectId.make("project:queued-steer-provider-switch"),
            title: "Queued steer provider switch",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* dispatch("first", CODEX_MODEL_SELECTION, { type: "start_immediately" });
          yield* Deferred.await(started);
          yield* worker.drain();
          yield* dispatch("codex-queued", CODEX_MODEL_SELECTION, { type: "queue_after_active" });
          yield* dispatch("claude-queued", CLAUDE_MODEL_SELECTION, { type: "queue_after_active" });
          const beforeSteer = yield* orchestrator.getThreadProjection(queuedThreadId);
          assert.deepEqual(
            beforeSteer.runs.map((run) => run.status),
            ["running", "queued", "queued"],
          );
          assert.equal(beforeSteer.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
          assert.lengthOf(beforeSteer.contextHandoffs, 0);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("event:queued-steer-provider-switch:first-turn-running"),
                type: "provider-turn.updated",
                threadId: queuedThreadId,
                runId: beforeSteer.runs[0]!.id,
                nodeId: beforeSteer.runs[0]!.rootNodeId!,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make("provider-turn:queued-steer-provider-switch:first"),
                  providerThreadId: beforeSteer.runs[0]!.providerThreadId!,
                  nodeId: beforeSteer.runs[0]!.rootNodeId!,
                  runAttemptId: beforeSteer.runs[0]!.activeAttemptId!,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
            ],
          });
          const queuedClaudeCompleted = yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              (event) =>
                event.event.type === "run.updated" &&
                event.event.runId === beforeSteer.runs[2]?.id &&
                event.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* dispatch("grok-steer", GROK_MODEL_SELECTION, {
            type: "restart_active",
            targetRunId: beforeSteer.runs[0]!.id,
          });
          const afterSteer = yield* orchestrator.getThreadProjection(queuedThreadId);
          assert.deepEqual(afterSteer.thread.modelSelection, GROK_MODEL_SELECTION);
          const interruptedTurn = afterSteer.providerTurns.find(
            (turn) => turn.runAttemptId === beforeSteer.runs[0]?.activeAttemptId,
          )!;
          const interruptedAttempt = afterSteer.attempts.find(
            (attempt) => attempt.id === beforeSteer.runs[0]?.activeAttemptId,
          )!;
          const interruptedAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("event:queued-steer-provider-switch:first-turn-interrupted"),
                type: "provider-turn.updated",
                threadId: queuedThreadId,
                runId: beforeSteer.runs[0]!.id,
                nodeId: beforeSteer.runs[0]!.rootNodeId!,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: interruptedAt,
                payload: {
                  ...interruptedTurn,
                  status: "interrupted",
                  completedAt: interruptedAt,
                },
              },
              {
                id: EventId.make("event:queued-steer-provider-switch:first-attempt-interrupted"),
                type: "run-attempt.updated",
                threadId: queuedThreadId,
                runId: beforeSteer.runs[0]!.id,
                nodeId: beforeSteer.runs[0]!.rootNodeId!,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: interruptedAt,
                payload: {
                  ...interruptedAttempt,
                  status: "interrupted",
                  completedAt: interruptedAt,
                },
              },
            ],
          });
          yield* worker.drain();
          yield* Fiber.join(queuedClaudeCompleted);
          return yield* orchestrator.getThreadProjection(queuedThreadId);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "queued-steer-provider-switch",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
        assert.deepEqual(
          projection.runs.map((run) => [run.providerInstanceId, run.status]),
          [
            [GROK_MODEL_SELECTION.instanceId, "completed"],
            [CODEX_MODEL_SELECTION.instanceId, "completed"],
            [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
          ],
        );
        const turns = yield* Ref.get(capturedTurns);
        assert.deepEqual(
          turns.map((turn) => turn.driver),
          [CODEX_DRIVER, GROK_DRIVER, CODEX_DRIVER, CLAUDE_DRIVER],
        );
        assert.include(turns[2]?.text ?? "", "Grok steered response");
        assert.include(turns[3]?.text ?? "", "Grok steered response");
        assert.include(turns[3]?.text ?? "", "Codex queued response");
        assert.deepEqual(
          projection.contextHandoffs.map((handoff) => handoff.targetRunId),
          [projection.runs[0]?.id, projection.runs[1]?.id, projection.runs[2]?.id],
        );
      }),
    ),
  );

  const queuedAccountSwitch = (
    release: "idle" | "roster" | "stop" | "startup" | "mixed" | "paused" | "session exit",
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("queued-account-switch");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const busy = release !== "idle";
        const followup = release === "roster" || release === "mixed";
        // The person stopped their own message; a schedule queued since goes on without it.
        const paused = release === "paused";
        const background = yield* Ref.make(busy);
        const alternateSelection: ModelSelection = {
          ...CODEX_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("codex-alternate"),
        };
        const alternateCapabilities = {
          ...CodexProviderCapabilitiesV2,
          canConsumeHandoffSummaries: false,
        };
        const adapters = [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            holdFirstTurn: started,
            backgroundWorkForThread: background,
            onInterrupt: Ref.set(background, false),
          }),
          makeTestAdapter({
            instanceId: alternateSelection.instanceId,
            driver: CODEX_DRIVER,
            capabilities: alternateCapabilities,
            modelSelection: alternateSelection,
            responseByRunOrdinal: {
              2: "Alternate account complete",
              3: "Scheduled complete",
              4: "Alternate account complete",
            },
            capturedTurns,
          }),
        ];
        const layerRegistry = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) => {
              const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
              return adapter === undefined
                ? Effect.fail(
                    new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                  )
                : Effect.succeed(adapter);
            },
            list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
            getMetadata: (instanceId) => {
              const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
              return adapter === undefined
                ? Effect.fail(
                    new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                  )
                : Effect.succeed({
                    driver: CODEX_DRIVER,
                    continuationKey: "codex:shared-native-account-history",
                    enabled: true,
                    capabilities:
                      instanceId === alternateSelection.instanceId
                        ? alternateCapabilities
                        : CodexProviderCapabilitiesV2,
                  });
            },
          }),
        );
        const queuedThreadId = ThreadId.make("thread:queued-account-switch");
        const projection = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-account-switch:create"),
            threadId: queuedThreadId,
            projectId: ProjectId.make("project:queued-account-switch"),
            title: "Queued account switch",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-account-switch:first"),
            threadId: queuedThreadId,
            messageId: MessageId.make("message:queued-account-switch:first"),
            text: "First account turn",
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(started);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-account-switch:second"),
            threadId: queuedThreadId,
            messageId: MessageId.make("message:queued-account-switch:second"),
            text: "Alternate account turn",
            attachments: [],
            modelSelection: alternateSelection,
            dispatchMode: { type: "queue_after_active" },
          });
          const queued = yield* orchestrator.getThreadProjection(queuedThreadId);
          assert.deepEqual(
            queued.runs.map((run) => run.status),
            ["running", "queued"],
          );
          assert.equal(queued.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
          const schedule = orchestrator.dispatch({
            type: "message.dispatch",
            threadId: queuedThreadId,
            commandId: CommandId.make("command:queued-account-switch:schedule"),
            messageId: MessageId.make("message:queued-account-switch:schedule"),
            scheduledTaskId: ScheduledTaskId.make("schedule:account-switch"),
            text: "Scheduled follow-up",
            createdBy: "user",
            creationSource: "web",
            modelSelection: alternateSelection,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const personsHold = orchestrator
            .getThreadProjection(queuedThreadId)
            .pipe(
              Effect.map(
                ({ runs }) =>
                  runs.find((run) => run.id === queued.runs[1]!.id)?.queueHoldReason?.kind,
              ),
            );
          if (paused) {
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("event:queued-account-switch:paused"),
                  type: "run.updated",
                  threadId: queuedThreadId,
                  runId: queued.runs[1]!.id,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...queued.runs[1]!,
                    queueHeld: true,
                    queueHoldReason: { kind: "manual" },
                  },
                },
              ],
            });
            yield* schedule;
          }
          const sourceNativeRef = queued.providerThreads.find(
            (providerThread) => providerThread.id === queued.runs[0]?.providerThreadId,
          )?.nativeThreadRef;
          assert.isNotNull(sourceNativeRef);
          const now = yield* DateTime.now;
          const owner = queued.providerThreads.find(
            (thread) => thread.id === queued.runs[0]?.providerThreadId,
          )!;
          const first = queued.runs[0]!;
          const roster = (running: boolean) => ({
            id: EventId.make("event:queued-account-switch:roster-" + running),
            type: "provider-thread.updated" as const,
            threadId: queuedThreadId,
            driver: owner.driver,
            providerInstanceId: owner.providerInstanceId,
            occurredAt: now,
            payload: {
              ...owner,
              pendingBackgroundTasks: running
                ? [
                    {
                      taskId: "shell",
                      kind: "command" as const,
                      description: "Build",
                      runId: first.id,
                    },
                  ]
                : [],
            },
          });
          yield* eventSink.write({
            events: [
              ...(busy ? [roster(true)] : []),
              {
                id: EventId.make("event:queued-account-switch:provider-complete"),
                type: "provider-turn.updated",
                threadId: queuedThreadId,
                runId: first.id,
                nodeId: first.rootNodeId!,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make("provider-turn:queued-account-switch:first"),
                  providerThreadId: first.providerThreadId!,
                  nodeId: first.rootNodeId!,
                  runAttemptId: first.activeAttemptId!,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make("event:queued-account-switch:first-complete"),
                type: "run.updated",
                threadId: queuedThreadId,
                runId: queued.runs[0]!.id,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
              },
            ],
          });
          yield* orchestrator.resumeQueuedRuns;
          if (busy) {
            const held = yield* orchestrator.getThreadProjection(queuedThreadId);
            const waiting = held.runs[paused ? 2 : 1];
            assert.equal(waiting?.status, "queued");
            assert.deepEqual(waiting?.queueHoldReason, {
              kind: "background_work",
              providerSessionId: owner.providerSessionId!,
            });
            if (paused) assert.equal(yield* personsHold, "manual");
            assert.equal(held.providerSessions[0]?.status, "ready");
            assert.lengthOf(yield* Ref.get(capturedTurns), 1);
            const refused = yield* orchestrator
              .dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make("command:queued-account-switch:manual"),
                threadId: queuedThreadId,
                messageId: MessageId.make("message:queued-account-switch:manual"),
                text: "Alternate account now",
                attachments: [],
                modelSelection: alternateSelection,
                dispatchMode: { type: "start_immediately" },
              })
              .pipe(Effect.flip);
            assert.equal(refused.cause, "Wait for background work or press Stop, then resend.");
            if (followup) {
              yield* schedule;
              const scheduled = (yield* orchestrator.getThreadProjection(queuedThreadId)).runs[2]!;
              assert.equal(scheduled.status, "queued");
              assert.deepEqual(scheduled.queueHoldReason, held.runs[1]!.queueHoldReason);
              if (release === "mixed") {
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make("event:queued-account-switch:manual"),
                      type: "run.updated",
                      threadId: queuedThreadId,
                      runId: scheduled.id,
                      occurredAt: now,
                      payload: { ...scheduled, queueHoldReason: { kind: "manual" } },
                    },
                  ],
                });
                // This write skips the chat's lock. A queue check that read the chat before it
                // must end while the work still runs, or it releases the hold it never saw.
                yield* orchestrator.resumeQueuedRuns;
              }
            }
            if (release === "stop") {
              yield* orchestrator.dispatch({
                type: "thread.stop",
                threadId: queuedThreadId,
                commandId: CommandId.make("command:queued-account-switch:stop"),
              });
              yield* worker.drain();
              assert.isFalse(yield* Ref.get(background), "Stop reached the owning provider");
            } else if (release === "session exit") {
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make("event:queued-account-switch:exited"),
                    type: "provider-session.updated",
                    threadId: queuedThreadId,
                    providerInstanceId: owner.providerInstanceId,
                    occurredAt: now,
                    payload: {
                      ...held.providerSessions.find(
                        (session) => session.id === owner.providerSessionId,
                      )!,
                      status: "stopped",
                    },
                  },
                ],
              });
            } else {
              yield* Ref.set(background, false);
              if (release === "startup") yield* orchestrator.resumeQueuedRuns;
              else yield* eventSink.write({ events: [roster(false)] });
            }
            if (release === "mixed") {
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.runId === held.runs[1]!.id &&
                    event.payload.status === "queued" &&
                    event.payload.queueHeld === false,
                ),
                Stream.runHead,
              );
              const waiting = (yield* orchestrator.getThreadProjection(queuedThreadId)).runs;
              assert.deepEqual(
                waiting.slice(1).map((run) => [run.status, run.queueHoldReason?.kind]),
                [
                  ["queued", undefined],
                  ["queued", "manual"],
                ],
              );
              assert.lengthOf(yield* Ref.get(capturedTurns), 1);
              yield* orchestrator.dispatch({
                type: "queue.resume",
                threadId: queuedThreadId,
                commandId: CommandId.make("resume-after-manual"),
              });
            }
          }

          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              (event) =>
                event.event.type === "run.updated" &&
                event.event.payload.ordinal === (followup || paused ? 3 : 2) &&
                event.event.payload.status === "completed",
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          if (paused) {
            assert.equal(yield* personsHold, "manual");
            yield* orchestrator.dispatch({
              type: "queue.resume",
              threadId: queuedThreadId,
              commandId: CommandId.make("resume-after-pause"),
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === 4 &&
                  event.payload.status === "completed",
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          }
          const delivered = yield* orchestrator.getThreadProjection(queuedThreadId);
          const targetNativeRef = delivered.providerThreads.find(
            (providerThread) => providerThread.id === delivered.runs[1]?.providerThreadId,
          )?.nativeThreadRef;
          assert.deepEqual(targetNativeRef, sourceNativeRef);
          return delivered;
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "queued-account-switch",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
        assert.deepEqual(
          projection.runs.map((run) => [run.providerInstanceId, run.status]),
          [
            [CODEX_MODEL_SELECTION.instanceId, "completed"],
            [alternateSelection.instanceId, "completed"],
            ...(followup || paused ? [[alternateSelection.instanceId, "completed"]] : []),
          ],
        );
        assert.lengthOf(projection.contextHandoffs, 0);
        assert.deepEqual(
          (yield* Ref.get(capturedTurns)).map((turn) => turn.text),
          [
            "First account turn",
            ...(paused ? ["Scheduled follow-up"] : []),
            "Alternate account turn",
            ...(followup ? ["Scheduled follow-up"] : []),
          ],
        );
      }),
    );

  it.live("resumes a queued account switch without requiring a portable handoff", () =>
    queuedAccountSwitch("idle"),
  );
  it.live.each(["roster", "stop", "startup", "mixed", "paused", "session exit"] as const)(
    "a queued account switch resumes only its own cohort on %s",
    queuedAccountSwitch,
  );

  const queuedProviderHandoff = (busy: boolean) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("queued-provider-switch");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const background = yield* Ref.make(busy);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("codex"),
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {
              1: "Codex current turn complete",
              2: "Codex first queued turn complete",
              3: "Codex second queued turn complete",
            },
            capturedTurns,
            holdFirstTurn: started,
            backgroundWorkForThread: background,
          }),
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 4: "Claude turn complete" },
            capturedTurns,
          }),
        ]);
        const queuedThreadId = ThreadId.make("thread:queued-provider-switch");
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
        const projection = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
          const dispatch = (ordinal: number, modelSelection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:queued-provider-switch:${ordinal}`),
              threadId: queuedThreadId,
              messageId: MessageId.make(`message:queued-provider-switch:${ordinal}`),
              text: `Prompt ${ordinal}`,
              attachments: [],
              modelSelection,
              dispatchMode: {
                type: ordinal === 1 ? "start_immediately" : "queue_after_active",
              },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-provider-switch:create"),
            threadId: queuedThreadId,
            projectId: ProjectId.make("project:queued-provider-switch"),
            title: "Queued provider switch",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* dispatch(1, CODEX_MODEL_SELECTION);
          yield* Deferred.await(started);
          yield* dispatch(2, CODEX_MODEL_SELECTION);
          yield* dispatch(3, CODEX_MODEL_SELECTION);
          yield* dispatch(4, CLAUDE_MODEL_SELECTION);
          const queued = yield* orchestrator.getThreadProjection(queuedThreadId);
          assert.deepEqual(
            queued.runs.map((run) => run.status),
            ["running", "queued", "queued", "queued"],
          );
          assert.equal(queued.thread.activeProviderThreadId, queued.runs[0]?.providerThreadId);
          assert.equal(queued.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
          assert.lengthOf(queued.contextHandoffs, 0);
          const activeSession = queued.providerSessions.find(
            (session) => session.providerInstanceId === CODEX_MODEL_SELECTION.instanceId,
          );
          assert.isDefined(activeSession);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              ...(["stopped", "error"] as const).map((status) => ({
                id: EventId.make(`event:queued-provider-switch:dead-session:${status}`),
                type: "provider-session.updated" as const,
                threadId: queuedThreadId,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: {
                  ...activeSession!,
                  id: ProviderSessionId.make(`provider-session:queued-provider-switch:${status}`),
                  status,
                },
              })),
              {
                id: EventId.make("event:queued-provider-switch:first-response"),
                type: "turn-item.updated",
                threadId: queuedThreadId,
                runId: queued.runs[0]!.id,
                nodeId: queued.runs[0]!.rootNodeId!,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("turn-item:queued-provider-switch:first-response"),
                  threadId: queuedThreadId,
                  runId: queued.runs[0]!.id,
                  nodeId: queued.runs[0]!.rootNodeId!,
                  providerThreadId: queued.runs[0]!.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 101,
                  status: "completed",
                  title: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "assistant_message",
                  messageId: MessageId.make("message:queued-provider-switch:first-response"),
                  text: "Codex current turn complete",
                  streaming: false,
                },
              },
              {
                id: EventId.make("event:queued-provider-switch:first-complete"),
                type: "run.updated",
                threadId: queuedThreadId,
                runId: queued.runs[0]!.id,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
              },
            ],
          });
          yield* orchestrator.resumeQueuedRuns;
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              (event) =>
                event.event.type === "run.updated" &&
                event.event.runId === queued.runs[3]?.id &&
                event.event.payload.status === "completed",
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          if (!busy) {
            const detachEvents = yield* eventSink.stream({ threadId: queuedThreadId }).pipe(
              Stream.filter((stored) => stored.event.type === "provider-session.detached"),
              Stream.take(1),
              Stream.runCollect,
            );
            assert.equal(
              detachEvents[0]?.event.type === "provider-session.detached"
                ? detachEvents[0].event.payload.providerSessionId
                : null,
              activeSession?.id,
            );
          }
          const startCommandId = CommandId.make(
            `command:system:start-queued:${queued.runs[3]!.id}`,
          );
          const detachEffects = (yield* effectOutbox.listByCommandId(startCommandId)).filter(
            (effect) => effect.request.type === "provider-session.detach",
          );
          assert.deepEqual(
            detachEffects.map((effect) =>
              effect.request.type === "provider-session.detach"
                ? effect.request.providerSessionId
                : null,
            ),
            busy ? [] : [activeSession?.id],
          );
          return yield* orchestrator.getThreadProjection(queuedThreadId);
        }).pipe(
          Effect.provide(
            Layer.merge(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "queued-provider-switch",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                layerRegistry,
                { databaseLayer: layerDatabase },
              ),
              layerOutboxProvided,
            ),
          ),
        );
        const turns = yield* Ref.get(capturedTurns);
        assert.deepEqual(
          projection.runs.map((run) => [run.providerInstanceId, run.status]),
          [
            ["codex", "completed"],
            ["codex", "completed"],
            ["codex", "completed"],
            ["claudeAgent", "completed"],
          ],
        );
        assert.deepEqual(
          turns.map((turn) => [turn.driver, turn.text.includes("Prompt 4")]),
          [
            ["codex", false],
            ["codex", false],
            ["codex", false],
            ["claudeAgent", true],
          ],
        );
        assert.lengthOf(projection.contextHandoffs, 1);
        assert.equal(projection.contextHandoffs[0]?.targetRunId, projection.runs[3]?.id);
        const handoffItem = projection.turnItems.find(
          (item) => item.type === "handoff" && item.runId === projection.runs[3]?.id,
        );
        assert.equal(
          handoffItem?.type === "handoff" ? handoffItem.contextHandoffId : null,
          projection.contextHandoffs[0]?.id,
        );
        const queuedUserItem = projection.turnItems.find(
          (item) => item.type === "user_message" && item.runId === projection.runs[3]?.id,
        );
        assert.isBelow(handoffItem?.ordinal ?? Infinity, queuedUserItem?.ordinal ?? -Infinity);
        assert.include(
          handoffItem?.type === "handoff" ? handoffItem.summary : "",
          "Codex second queued turn complete",
        );
        assert.include(turns[3]?.text ?? "", "Codex current turn complete");
        assert.include(turns[3]?.text ?? "", "Codex first queued turn complete");
        assert.include(turns[3]?.text ?? "", "Codex second queued turn complete");
      }),
    );

  it.live("finishes earlier queued Codex turns before handing context to queued Claude", () =>
    queuedProviderHandoff(false),
  );
  it.live("keeps the original session running while handing context to a queued provider", () =>
    queuedProviderHandoff(true),
  );

  it.live.each([
    [GROK_DRIVER, GROK_MODEL_SELECTION, AcpProviderCapabilitiesV2],
    [CLAUDE_DRIVER, CLAUDE_MODEL_SELECTION, ClaudeProviderCapabilitiesV2],
  ] as const)(
    "refuses a rewind before changing files while %s still runs a server",
    ([driver, modelSelection, capabilities]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("undo-background");
          const busy = yield* Ref.make(false);
          const rollbacks = yield* Ref.make<
            ReadonlyArray<readonly [ProviderDriverKind, number, boolean]>
          >([]);
          const adapter = makeTestAdapter({
            instanceId: modelSelection.instanceId,
            driver,
            capabilities,
            modelSelection,
            responseByRunOrdinal: { 1: "Server started" },
            capturedTurns: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
            backgroundWork: busy,
            rollbacks,
          });
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("undo-background-create"),
              threadId,
              projectId,
              title: "Rewind",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("undo-background-send"),
              threadId,
              messageId: MessageId.make("undo-background"),
              text: "Start a server",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
            const target = checkpoints.find((checkpoint) => (checkpoint.appRunOrdinal ?? 0) === 0)!;
            const rewind = (id: string) =>
              orchestrator.dispatch({
                type: "checkpoint.rollback",
                commandId: CommandId.make(id),
                threadId,
                scopeId: target.scopeId,
                checkpointId: target.id,
              });
            yield* Ref.set(busy, true);
            const refusal = yield* rewind("undo-while-busy").pipe(Effect.flip);
            assert.equal(refusal.cause, "Wait for background work or press Stop, then try again.");
            const before = yield* orchestrator.getThreadProjection(threadId);
            assert.isNull(before.thread.rollbackRequestId ?? null);
            assert.equal(before.runs[0]?.status, "completed");
            assert.isEmpty(yield* Ref.get(rollbacks));
            yield* Ref.set(busy, false);
            yield* rewind("undo-after-exit");
            yield* worker.drain();
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" && event.payload.status === "rolled_back",
              ),
              Stream.runHead,
            );
            assert.lengthOf(yield* Ref.get(rollbacks), 1);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                { name: "undo-background" },
                ProviderAdapterRegistry.layerFromAdapters([adapter]),
              ),
            ),
          );
        }),
      ),
  );

  // regression: #16000 thread setting changes must not end a Claude session's background work
  it.live.each([
    ["runtime mode", "runtime-mode"],
    ["worktree", "worktree"],
    ["shared session worktree", "shared-worktree"],
    ["provider instance", "instance"],
  ] as const)("keeps background work alive when the %s changes on an idle thread", ([, change]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`settings-background-${change}`);
        const nextCwd = yield* checkpointWorkspace(`settings-background-${change}-next`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const backgroundWork = yield* Ref.make(false);
        const shared = change === "shared-worktree";
        const secondSelection: ModelSelection = {
          ...CLAUDE_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("claude-second-account"),
        };
        const threadId = ThreadId.make(`thread:settings-background-${change}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:settings-background-${change}:create`),
            threadId,
            projectId: ProjectId.make(`project:settings-background-${change}`),
            title: "Settings change with background work",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:settings-background-${change}:send`),
            threadId,
            messageId: MessageId.make(`message:settings-background-${change}:send`),
            text: "Start background work",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          const afterFirst = yield* orchestrator.getThreadProjection(threadId);
          const session = afterFirst.providerSessions[0];
          assert.equal(session?.status, "ready");
          // The turn ended but a background subagent keeps running in the CLI process.
          yield* Ref.set(backgroundWork, true);

          const apply = (commandId: CommandId) =>
            orchestrator.dispatch(
              change === "runtime-mode"
                ? {
                    type: "thread.runtime-mode.set",
                    commandId,
                    threadId,
                    runtimeMode: "auto-accept-edits",
                  }
                : change === "worktree" || shared
                  ? { type: "thread.metadata.update", commandId, threadId, worktreePath: nextCwd }
                  : {
                      type: "thread.model-selection.set",
                      commandId,
                      threadId,
                      modelSelection: secondSelection,
                    },
            );
          const refusal = yield* apply(
            CommandId.make(`command:settings-background-${change}:change`),
          ).pipe(Effect.flip);
          assert.equal(refusal.cause, "Wait for background work or press Stop, then try again.");
          yield* worker.drain();

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.thread.worktreePath, cwd);
          assert.equal(projection.thread.runtimeMode, "full-access");
          assert.equal(projection.thread.providerInstanceId, CLAUDE_MODEL_SELECTION.instanceId);
          assert.deepEqual(
            projection.providerSessions.map((candidate) => [candidate.id, candidate.status]),
            [[session!.id, "ready"]],
          );
          yield* Ref.set(backgroundWork, false);
          yield* apply(CommandId.make(`command:settings-background-${change}:retry`));
          yield* worker.drain();
          const changed = (yield* orchestrator.getThreadProjection(threadId)).thread;
          if (change === "runtime-mode") assert.equal(changed.runtimeMode, "auto-accept-edits");
          if (change === "worktree" || shared) assert.equal(changed.worktreePath, nextCwd);
          if (change === "instance")
            assert.equal(changed.providerInstanceId, secondSelection.instanceId);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `settings-background-${change}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              ProviderAdapterRegistry.layerFromAdapters([
                makeTestAdapter({
                  instanceId: CLAUDE_MODEL_SELECTION.instanceId,
                  driver: CLAUDE_DRIVER,
                  capabilities: shared ? CodexProviderCapabilitiesV2 : ClaudeProviderCapabilitiesV2,
                  modelSelection: CLAUDE_MODEL_SELECTION,
                  responseByRunOrdinal: { 1: "Background work started" },
                  capturedTurns,
                  ...(shared ? { backgroundWorkForThread: backgroundWork } : { backgroundWork }),
                }),
                makeTestAdapter({
                  instanceId: secondSelection.instanceId,
                  driver: CLAUDE_DRIVER,
                  capabilities: ClaudeProviderCapabilitiesV2,
                  modelSelection: secondSelection,
                  responseByRunOrdinal: {},
                  capturedTurns,
                }),
              ]),
            ),
          ),
        );
      }),
    ),
  );

  it.live.each([
    ["looser", "auto"],
    ["repeated", "auto-accept-edits"],
    ["stricter", "approval-required"],
  ] as const)("a %s permission mode picked while Claude works", ([kind, picked]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`mode-while-running-${kind}`);
        const started = yield* Deferred.make<void>();
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const threadId = ThreadId.make(`thread:mode-while-running-${kind}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:mode-while-running:create"),
            threadId,
            projectId: ProjectId.make("project:mode-while-running"),
            title: "Mode picked while running",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:mode-while-running:send"),
            threadId,
            messageId: MessageId.make("message:mode-while-running:send"),
            text: "Work for a while",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          // The turn goes on after its start is done.
          yield* worker.drain();
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("command:mode-while-running:mode"),
            threadId,
            runtimeMode: picked,
          });
          yield* worker.drain();
          if (kind === "stricter")
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) => event.type === "run.updated" && event.payload.completedAt !== null,
              ),
              Stream.runHead,
            );
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const error = projection.turnItems.find((item) => item.type === "error");
          assert.deepEqual(
            {
              mode: projection.thread.runtimeMode === picked,
              run: projection.runs.map((run) => run.status),
              sessions: projection.providerSessions.length,
              words: error?.type === "error" ? error.failure.message : undefined,
            },
            kind === "looser" || kind === "repeated"
              ? { mode: true, run: ["running"], sessions: 1, words: undefined }
              : {
                  mode: true,
                  run: ["interrupted"],
                  sessions: 0,
                  words:
                    "The agent's permissions changed, so its turn was stopped. Send a message to go on.",
                },
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: `mode-while-running-${kind}` },
              ProviderAdapterRegistry.layerFromAdapters([
                makeTestAdapter({
                  instanceId: CLAUDE_MODEL_SELECTION.instanceId,
                  driver: CLAUDE_DRIVER,
                  capabilities: ClaudeProviderCapabilitiesV2,
                  modelSelection: CLAUDE_MODEL_SELECTION,
                  responseByRunOrdinal: {},
                  capturedTurns,
                  holdFirstTurn: started,
                }),
              ]),
            ),
          ),
        );
      }),
    ),
  );

  it.live("an agent restarted while it works says so, not that its connection broke", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("restarted-while-running");
        const started = yield* Deferred.make<void>();
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const threadId = ThreadId.make("thread:restarted-while-running");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:restarted-while-running:create"),
            threadId,
            projectId: ProjectId.make("project:restarted-while-running"),
            title: "Restarted while running",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:restarted-while-running:send"),
            threadId,
            messageId: MessageId.make("message:restarted-while-running:send"),
            text: "Work for a while",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:restarted-while-running:queue"),
            threadId,
            messageId: MessageId.make("message:restarted-while-running:queue"),
            text: "Wait for me",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "queue_after_active" },
          });
          const session = (yield* orchestrator.getThreadProjection(threadId)).providerSessions[0]!;
          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("command:restarted-while-running:detach"),
            threadId,
            providerSessionId: session.id,
            reason: "client-requested",
          });
          yield* worker.drain();
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.completedAt !== null,
            ),
            Stream.runHead,
          );
          const { runs, attempts, nodes, turnItems } =
            yield* orchestrator.getThreadProjection(threadId);
          assert.equal(runs[0]?.status, "interrupted");
          assert.equal(runs[0]?.automaticProviderRetry, undefined);
          assert.equal(attempts[0]?.status, "interrupted");
          assert.equal(
            nodes.find((node) => node.id === runs[0]?.rootNodeId)?.status,
            "interrupted",
          );
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === runs[1]?.id &&
                (event.payload.queueHeld === true || event.payload.status !== "queued"),
            ),
            Stream.runHead,
          );
          const held = (yield* orchestrator.getThreadProjection(threadId)).runs[1];
          assert.equal(held?.status, "queued");
          assert.equal(held?.queueHoldReason?.kind, "manual");
          const shell = yield* orchestrator.getThreadShell(threadId);
          assert.equal(shell?.status, "interrupted");
          assert.equal(shell?.lastError, null);
          assert.deepEqual(
            turnItems.flatMap((item) =>
              item.type === "error"
                ? [[item.status, item.title, item.failure.code, item.failure.message]]
                : [],
            ),
            [
              [
                "failed",
                "Turn stopped",
                TURN_STOPPED_CODE,
                "The agent was stopped, and its turn with it. Send a message to go on.",
              ],
            ],
          );
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          assert.lengthOf(yield* Ref.get(capturedTurns), 1);
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("command:restarted-while-running:resume"),
            threadId,
          });
          yield* worker.drain();
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === held?.id &&
                event.payload.completedAt !== null,
            ),
            Stream.runHead,
          );
          const sent = yield* Ref.get(capturedTurns);
          assert.lengthOf(sent, 2);
          assert.equal(sent[0]?.text, "Work for a while");
          assert.include(sent[1]?.text, "Work for a while");
          assert.match(sent[1]!.text, /User message:\nWait for me$/u);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "restarted-while-running" },
              ProviderAdapterRegistry.layerFromAdapters([
                makeTestAdapter({
                  instanceId: CLAUDE_MODEL_SELECTION.instanceId,
                  driver: CLAUDE_DRIVER,
                  capabilities: ClaudeProviderCapabilitiesV2,
                  modelSelection: CLAUDE_MODEL_SELECTION,
                  responseByRunOrdinal: {},
                  capturedTurns,
                  holdFirstTurn: started,
                }),
              ]),
            ),
          ),
        );
      }),
    ),
  );

  it.live("a stricter permission mode saved just after the turn began stops it too", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mode-as-turn-begins");
        const opening = yield* Deferred.make<void>();
        const open = yield* Deferred.make<void>();
        const began = yield* Deferred.make<void>();
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const threadId = ThreadId.make("thread:mode-as-turn-begins");
        const adapter = makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: began,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:mode-as-turn-begins:create"),
            threadId,
            projectId: ProjectId.make("project:mode-as-turn-begins"),
            title: "Mode saved as the turn begins",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:mode-as-turn-begins:send"),
            threadId,
            messageId: MessageId.make("message:mode-as-turn-begins:send"),
            text: "Work for a while",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(opening);
          // The command looks at the chat while the turn is starting and is saved once it runs.
          const { commitCommand } = eventSink;
          const spy = vi
            .spyOn(eventSink, "commitCommand")
            .mockImplementation((input) =>
              input.commandType === "thread.runtime-mode.set"
                ? Deferred.succeed(open, undefined).pipe(
                    Effect.andThen(Deferred.await(began)),
                    Effect.andThen(commitCommand(input)),
                  )
                : commitCommand(input),
            );
          yield* orchestrator
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("command:mode-as-turn-begins:mode"),
              threadId,
              runtimeMode: "approval-required",
            })
            .pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
          yield* worker.drain();
          const stopped = yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.status === "interrupted",
            ),
            Stream.runHead,
            Effect.timeoutOption("10 seconds"),
          );
          assert.equal(stopped._tag, "Some", "the turn went on in the looser mode");
          const { thread, runs, providerSessions } =
            yield* orchestrator.getThreadProjection(threadId);
          assert.equal(thread.runtimeMode, "approval-required");
          assert.deepEqual(
            runs.map((run) => run.status),
            ["interrupted"],
          );
          assert.lengthOf(providerSessions, 0);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "mode-as-turn-begins" },
              ProviderAdapterRegistry.layerFromAdapters([
                {
                  ...adapter,
                  openSession: (input) =>
                    Deferred.succeed(opening, undefined).pipe(
                      Effect.andThen(Deferred.await(open)),
                      Effect.andThen(adapter.openSession(input)),
                    ),
                },
              ]),
            ),
          ),
        );
      }),
    ),
  );

  it.live.each([
    ["stricter", "approval-required", "is silent about", "interrupted"],
    ["stricter", "approval-required", "refuses", "interrupted"],
    ["looser", "full-access", "is silent about", "running"],
  ] as const)("a %s mode (%s) that a working agent %s", ([, picked, answer, status]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mode-not-taken");
        const began = yield* Deferred.make<void>();
        const asked = yield* Deferred.make<void>();
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const threadId = ThreadId.make("thread:mode-not-taken");
        const adapter = makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: {
            ...ClaudeProviderCapabilitiesV2,
            sessions: {
              ...ClaudeProviderCapabilitiesV2.sessions,
              supportsRuntimeModeSwitchInSession: true,
              appliesRuntimeModeChangesImmediately: true,
            },
          },
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: began,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:mode-not-taken:create"),
            threadId,
            projectId: ProjectId.make("project:mode-not-taken"),
            title: "Mode not taken",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "auto",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:mode-not-taken:send"),
            threadId,
            messageId: MessageId.make("message:mode-not-taken:send"),
            text: "Work for a while",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("command:mode-not-taken:mode"),
            threadId,
            runtimeMode: picked,
          });
          yield* Deferred.await(asked);
          yield* worker.drain();
          if (status === "interrupted") {
            const stopped = yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" && event.payload.status === "interrupted",
              ),
              Stream.runHead,
              Effect.timeoutOption("10 seconds"),
            );
            assert.equal(stopped._tag, "Some", "the turn went on in the looser mode");
          }
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => run.status),
            [status],
          );
          const error = projection.turnItems.find((item) => item.type === "error");
          assert.equal(
            error?.type === "error" ? error.failure.message : undefined,
            status === "interrupted"
              ? "The agent's permissions changed, so its turn was stopped. Send a message to go on."
              : undefined,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "mode-not-taken" },
              ProviderAdapterRegistry.layerFromAdapters([
                {
                  ...adapter,
                  openSession: (input) =>
                    Effect.map(adapter.openSession(input), (runtime) => ({
                      ...runtime,
                      setRuntimeMode: () =>
                        Effect.andThen(
                          Deferred.succeed(asked, undefined),
                          answer === "refuses"
                            ? Effect.fail(
                                new ProviderAdapter.ProviderAdapterProtocolError({
                                  driver: CLAUDE_DRIVER,
                                  detail: "The mode can't change now",
                                }),
                              )
                            : Effect.succeed("unanswered" as const),
                        ),
                    })),
                },
              ]),
            ),
          ),
        );
      }),
    ),
  );

  it.live("fails an unsupported queued handoff and advances to the next queued provider", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("queued-handoff-rejection");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const rejectedThreadId = ThreadId.make("thread:queued-handoff-rejection");
        const rejectedMessageId = MessageId.make("message:queued-handoff-rejection:claude");
        const unsupportedClaudeCapabilities = {
          ...ClaudeProviderCapabilitiesV2,
          context: {
            ...ClaudeProviderCapabilitiesV2.context,
            canConsumeHandoffSummaries: false,
          },
        };
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 3: "Later Codex queued turn complete" },
            capturedTurns,
            holdFirstTurn: started,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: unsupportedClaudeCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ]);
        const projection = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-handoff-rejection:create"),
            threadId: rejectedThreadId,
            projectId: ProjectId.make("project:queued-handoff-rejection"),
            title: "Queued handoff rejection",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-handoff-rejection:first"),
            threadId: rejectedThreadId,
            messageId: MessageId.make("message:queued-handoff-rejection:first"),
            text: "First Codex turn",
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(started);
          const active = yield* orchestrator.getThreadProjection(rejectedThreadId);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("event:queued-handoff-rejection:existing-item"),
                type: "turn-item.updated",
                threadId: rejectedThreadId,
                runId: active.runs[0]!.id,
                nodeId: active.runs[0]!.rootNodeId!,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("turn-item:queued-handoff-rejection:existing-item"),
                  threadId: rejectedThreadId,
                  runId: active.runs[0]!.id,
                  nodeId: active.runs[0]!.rootNodeId!,
                  providerThreadId: active.runs[0]!.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 150,
                  status: "completed",
                  title: null,
                  inputIntent: "turn_start",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "user_message",
                  messageId: rejectedMessageId,
                  text: "Unsupported Claude turn",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-handoff-rejection:claude"),
            threadId: rejectedThreadId,
            messageId: rejectedMessageId,
            text: "Unsupported Claude turn",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "queue_after_active" },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-handoff-rejection:later"),
            threadId: rejectedThreadId,
            messageId: MessageId.make("message:queued-handoff-rejection:later"),
            text: "Later Codex turn",
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "queue_after_active" },
          });
          const queued = yield* orchestrator.getThreadProjection(rejectedThreadId);
          assert.deepEqual(
            queued.runs.map((run) => run.status),
            ["running", "queued", "queued"],
          );
          const queuedItem = queued.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === rejectedMessageId,
          );
          assert.equal(queuedItem?.runId, queued.runs[1]?.id);
          assert.equal(queuedItem?.providerThreadId, queued.runs[1]?.providerThreadId);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("event:queued-handoff-rejection:first-complete"),
                type: "run.updated",
                threadId: rejectedThreadId,
                runId: queued.runs[0]!.id,
                providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
              },
            ],
          });
          yield* orchestrator.resumeQueuedRuns;
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              (event) =>
                event.event.type === "run.updated" &&
                event.event.runId === queued.runs[2]?.id &&
                event.event.payload.status === "completed",
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          return yield* orchestrator.getThreadProjection(rejectedThreadId);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "queued-handoff-rejection",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
        assert.deepEqual(
          projection.runs.map((run) => run.status),
          ["completed", "failed", "completed"],
        );
        assert.equal(projection.runs[1]?.queuePosition, null);
        assert.equal(
          projection.attempts.find((attempt) => attempt.runId === projection.runs[1]?.id)?.status,
          "failed",
        );
        assert.equal(
          projection.nodes.find((node) => node.runId === projection.runs[1]?.id)?.status,
          "failed",
        );
        assert.equal(projection.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
        assert.lengthOf(projection.contextHandoffs, 1);
        assert.include((yield* Ref.get(capturedTurns)).at(-1)!.text, "Unsupported Claude turn");
        const failureItem = projection.turnItems.find(
          (item) => item.type === "error" && item.runId === projection.runs[1]?.id,
        );
        assert.equal(
          failureItem?.type === "error" ? failureItem.failure.code : null,
          "context_handoff_unsupported",
        );
        assert.deepEqual(
          (yield* Ref.get(capturedTurns)).map((turn) => turn.driver),
          [CODEX_DRIVER, CODEX_DRIVER],
        );
      }),
    ),
  );

  const importedFailureScenario = (queueBeforeFailure: boolean) =>
    Effect.scoped(
      Effect.gen(function* () {
        const importedThreadId = ThreadId.make("thread:provider-switch:legacy-import");
        const importedProjectId = ProjectId.make("project:provider-switch:legacy-import");
        const failedPrompt = "This first provider attempt should fail.";
        const recoveryPrompt = "What was the imported release marker?";
        const cwd = yield* checkpointWorkspace("provider-switch-legacy-import");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const firstTurnStarted = yield* Deferred.make<void>();
        const releaseFirstTurn = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("codex"),
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failedRunOrdinals: new Set([1]),
            ...(queueBeforeFailure ? { holdFirstTurn: firstTurnStarted, releaseFirstTurn } : {}),
          }),
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "The imported release marker is violet." },
            capturedTurns,
          }),
        ]);
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerEventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
        const layerProjectionStoreProvided = ProjectionStore.layer.pipe(
          Layer.provideMerge(layerDatabase),
        );
        const layerStoresProvided = Layer.mergeAll(
          layerDatabase,
          layerEventStoreProvided,
          layerProjectionStoreProvided,
        );
        const layerEventSinkProvided = EventSink.layer.pipe(Layer.provide(layerStoresProvided));
        const layerImporterProvided = LegacyV1ThreadImporter.layer.pipe(
          Layer.provide(Layer.mergeAll(layerStoresProvided, layerEventSinkProvided)),
        );
        const layerMaintenanceProvided = ProjectionMaintenance.layer.pipe(
          Layer.provide(layerStoresProvided),
        );
        const layerOrchestratorProvided = ProviderReplayHarness.layerWithRegistry(
          {
            name: "provider-switch-legacy-import",
            runtimePolicyOverride: {
              cwd,
              approvalPolicy: "never",
              sandboxPolicy: {
                type: "readOnly",
                access: { type: "fullAccess" },
                networkAccess: false,
              },
            },
          },
          layerRegistry,
          { databaseLayer: layerDatabase },
        );
        const layerTest = Layer.mergeAll(
          layerStoresProvided,
          layerImporterProvided,
          layerMaintenanceProvided,
          layerOrchestratorProvided,
        );

        const projection = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
          const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        ) VALUES (
          ${importedProjectId},
          'Imported provider switch project',
          ${cwd},
          '{"instanceId":"codex","model":"gpt-5.4"}',
          '[]',
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
          NULL
        )
      `;
          yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          settled_override,
          settled_at,
          deleted_at
        ) VALUES (
          ${importedThreadId},
          ${importedProjectId},
          'Imported provider switch thread',
          '{"instanceId":"codex","model":"gpt-5.4"}',
          'full-access',
          'default',
          'main',
          ${cwd},
          NULL,
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
          NULL,
          NULL,
          NULL,
          NULL
        )
      `;
          yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        ) VALUES
          (
            'message:provider-switch:legacy-import:user',
            ${importedThreadId},
            NULL,
            'user',
            'Remember that the imported release marker is violet.',
            '[]',
            0,
            '2026-01-01T01:00:00.000Z',
            '2026-01-01T01:00:00.000Z'
          ),
          (
            'message:provider-switch:legacy-import:assistant',
            ${importedThreadId},
            NULL,
            'assistant',
            'I will remember violet.',
            '[]',
            0,
            '2026-01-01T01:01:00.000Z',
            '2026-01-01T01:01:00.000Z'
          )
      `;

          yield* importer.reconcileShells;
          yield* maintenance.rebuild;
          yield* importer.ensureTranscript(importedThreadId);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:provider-switch:legacy-import:failed"),
            threadId: importedThreadId,
            messageId: MessageId.make("message:provider-switch:legacy-import:failed"),
            text: failedPrompt,
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          if (queueBeforeFailure) {
            yield* Deferred.await(firstTurnStarted);
          } else {
            yield* waitForIdle(importedThreadId);
          }
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:provider-switch:legacy-import:recovery"),
            threadId: importedThreadId,
            messageId: MessageId.make("message:provider-switch:legacy-import:recovery"),
            text: recoveryPrompt,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: {
              type: queueBeforeFailure ? "queue_after_active" : "start_immediately",
            },
          });
          if (queueBeforeFailure) {
            const queued = yield* orchestrator.getThreadProjection(importedThreadId);
            assert.deepEqual(
              queued.runs.map((run) => run.status),
              ["running", "queued"],
            );
            assert.deepEqual(
              queued.contextHandoffs.map((handoff) => handoff.targetRunId),
              [queued.runs[0]?.id],
            );
            yield* Deferred.succeed(releaseFirstTurn, undefined);
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                (event) =>
                  event.event.type === "run.updated" &&
                  event.event.runId === queued.runs[1]?.id &&
                  event.event.payload.status === "completed",
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          } else {
            yield* waitForIdle(importedThreadId);
          }
          const beforeRebuild = yield* orchestrator.getThreadProjection(importedThreadId);
          for (const attempt of beforeRebuild.attempts) {
            const nativeId = beforeRebuild.providerThreads.find(
              (thread) => thread.id === attempt.providerThreadId,
            )?.nativeThreadRef?.nativeId;
            assert.isDefined(nativeId);
            assert.equal(attempt.nativeThreadId, nativeId);
          }
          yield* maintenance.rebuild;
          const rebuilt = yield* orchestrator.getThreadProjection(importedThreadId);
          assert.deepEqual(rebuilt.attempts, beforeRebuild.attempts);
          return rebuilt;
        }).pipe(Effect.provide(layerTest));

        const turns = yield* Ref.get(capturedTurns);
        assert.deepEqual(
          projection.runs.map((run) => [run.providerInstanceId, run.status]),
          [
            ["codex", "failed"],
            ["claudeAgent", "completed"],
          ],
        );
        assert.sameDeepMembers(
          projection.contextHandoffs.map((handoff) => [
            handoff.targetRunId,
            handoff.strategy,
            handoff.status,
          ]),
          [
            [projection.runs[0]?.id, "manual_context", "ready"],
            [projection.runs[1]?.id, "manual_context", "ready"],
            [projection.runs[1]?.id, "full_thread_summary", "ready"],
          ],
        );
        const recoveryHandoff = projection.contextHandoffs.find(
          (handoff) => handoff.id === projection.runs[1]?.contextHandoffId,
        );
        assert.equal(recoveryHandoff?.strategy, "full_thread_summary");
        assert.include(recoveryHandoff?.summaryText ?? "", failedPrompt);
        if (queueBeforeFailure) {
          const handoffItem = projection.turnItems.find(
            (item) => item.type === "handoff" && item.runId === projection.runs[1]?.id,
          );
          assert.equal(
            handoffItem?.type === "handoff" ? handoffItem.contextHandoffId : null,
            recoveryHandoff?.id,
          );
        }
        assert.include(turns[1]?.text ?? "", "Context handoff (manual_context):");
        assert.include(turns[1]?.text ?? "", "imported release marker is violet");
        assert.include(turns[1]?.text ?? "", "I will remember violet.");
        assert.include(turns[1]?.text ?? "", recoveryPrompt);
        assert.include(turns[1]?.text ?? "", failedPrompt);
      }),
    );

  it.live("reissues imported v1 context when switching after the first provider fails", () =>
    importedFailureScenario(false),
  );
  it.live(
    "reissues imported v1 context when a queued provider starts after the first provider fails",
    () => importedFailureScenario(true),
  );

  it.live("uses portable fallback when native resume fails after a provider switch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("provider-switch");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const codexNativeThreadGeneration = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("codex"),
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {
              1: "codex before switch",
              3: "codex after return",
            },
            capturedTurns,
            failResume: true,
            nativeThreadGeneration: codexNativeThreadGeneration,
          }),
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "claude switched response" },
            capturedTurns,
          }),
        ]);
        const commands = [
          {
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:provider-switch:create"),
            threadId,
            projectId,
            title: "Provider switch",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
          {
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:provider-switch:codex"),
            threadId,
            messageId: MessageId.make("message:provider-switch:codex"),
            text: firstPrompt,
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          },
          {
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:provider-switch:claude"),
            threadId,
            messageId: MessageId.make("message:provider-switch:claude"),
            text: claudePrompt,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          },
          {
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:provider-switch:return"),
            threadId,
            messageId: MessageId.make("message:provider-switch:return"),
            text: returnPrompt,
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          },
        ] satisfies ReadonlyArray<OrchestrationV2Command>;

        const projection = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch(commands[0]!);
          yield* orchestrator.dispatch(commands[1]!);
          yield* waitForIdle(threadId);
          yield* orchestrator.dispatch(commands[2]!);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            CLAUDE_MODEL_SELECTION,
          );
          yield* waitForIdle(threadId);
          // Stopping the shared Codex process drops its loaded native thread, so
          // returning to Codex has to resume it (and fall back when that fails).
          const codexSession = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerSessions.find(
            (session) => session.providerInstanceId === CODEX_MODEL_SELECTION.instanceId,
          )!;
          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("command:provider-switch:stop-codex"),
            threadId,
            providerSessionId: codexSession.id,
          });
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          yield* orchestrator.dispatch(commands[3]!);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            CODEX_MODEL_SELECTION,
          );
          return yield* waitForIdle(threadId);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "provider-switch",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
        const turns = yield* Ref.get(capturedTurns);

        assert.deepEqual(
          projection.runs.map((run) => [run.providerInstanceId, run.status]),
          [
            ["codex", "completed"],
            ["claudeAgent", "completed"],
            ["codex", "completed"],
          ],
        );
        assert.lengthOf(projection.providerThreads, 2);
        assert.equal(projection.runs[0]?.providerThreadId, projection.runs[2]?.providerThreadId);
        assert.notEqual(projection.runs[0]?.providerThreadId, projection.runs[1]?.providerThreadId);
        // The failed resume bound a fresh native Codex thread to the same row.
        assert.equal(yield* Ref.get(codexNativeThreadGeneration), 2);
        const codexThread = projection.providerThreads.find(
          (providerThread) => providerThread.id === projection.runs[2]?.providerThreadId,
        );
        assert.equal(codexThread?.nativeThreadRef?.nativeId, `codex:${threadId}:1`);
        assert.deepEqual(
          projection.contextHandoffs.map((handoff) => [
            handoff.strategy,
            handoff.coveredRunOrdinals,
            handoff.delivery?.status,
            handoff.delivery?.nativeThreadId,
          ]),
          [
            ["full_thread_summary", { from: 1, to: 1 }, "inline", `claudeAgent:${threadId}`],
            ["delta_since_target_last_seen", { from: 2, to: 2 }, "inline", `codex:${threadId}:1`],
            ["full_thread_summary", { from: 1, to: 2 }, "inline", `codex:${threadId}:1`],
          ],
        );
        assert.deepEqual(
          projection.contextTransfers.map((transfer) => [
            transfer.type,
            transfer.status,
            transfer.resolution?.strategy,
          ]),
          [
            ["provider_handoff", "consumed", "portable_context"],
            ["provider_handoff", "consumed", "delta_context"],
            ["provider_handoff", "resolved_portable", "portable_context"],
          ],
        );
        assert.deepEqual(
          projection.turnItems
            .filter((item) => item.type === "user_message")
            .map((item) => item.text),
          [firstPrompt, claudePrompt, returnPrompt],
        );
        assert.deepEqual(
          projection.providerThreads.map((providerThread) => [
            providerThread.driver,
            providerThread.status,
            providerThread.handoffIds.length,
          ]),
          [
            ["codex", "idle", 1],
            ["claudeAgent", "idle", 1],
          ],
        );
        assert.equal(turns[0]?.text, firstPrompt);
        assert.include(turns[1]?.text ?? "", "Context handoff (full_thread_summary):");
        assert.include(turns[1]?.text ?? "", "codex before switch");
        assert.include(turns[1]?.text ?? "", claudePrompt);
        // The fresh native thread has none of the earlier Codex turn, so the
        // portable fallback re-sends it alongside the Claude delta.
        assert.include(turns[2]?.text ?? "", "Context handoff (full_thread_summary):");
        assert.include(turns[2]?.text ?? "", "Context handoff (delta_since_target_last_seen):");
        assert.include(turns[2]?.text ?? "", "codex before switch");
        assert.include(turns[2]?.text ?? "", "claude switched response");
        assert.include(turns[2]?.text ?? "", returnPrompt);
        assert.equal(turns[0]?.providerThreadId, turns[2]?.providerThreadId);
      }),
    ),
  );

  it.live("resolves a Claude fork into portable Codex context on first dispatch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sourceThreadId = ThreadId.make("thread:cross-provider-fork:source");
        const targetThreadId = ThreadId.make("thread:cross-provider-fork:target");
        const sourcePrompt = "Remember that the release color is violet.";
        const targetPrompt = "What release color did we choose?";
        const cwd = yield* checkpointWorkspace("cross-provider-fork");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("codex"),
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "The release color is violet." },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "I will remember violet." },
            capturedTurns,
          }),
        ]);
        const commands = [
          {
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:cross-provider-fork:create"),
            threadId: sourceThreadId,
            projectId,
            title: "Cross-provider fork source",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
          {
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:cross-provider-fork:source"),
            threadId: sourceThreadId,
            messageId: MessageId.make("message:cross-provider-fork:source"),
            text: sourcePrompt,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          },
          {
            type: "thread.fork",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:cross-provider-fork:fork"),
            sourceThreadId,
            targetThreadId,
            sourcePoint: { type: "latest_stable" },
            title: "Cross-provider fork target",
          },
          {
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:cross-provider-fork:target"),
            threadId: targetThreadId,
            messageId: MessageId.make("message:cross-provider-fork:target"),
            text: targetPrompt,
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          },
        ] satisfies ReadonlyArray<OrchestrationV2Command>;

        const targetProjection = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch(commands[0]!);
          yield* orchestrator.dispatch(commands[1]!);
          yield* waitForIdle(sourceThreadId);
          yield* orchestrator.dispatch(commands[2]!);
          yield* orchestrator.dispatch(commands[3]!);
          return yield* waitForIdle(targetThreadId);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "cross-provider-fork",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
        const turns = yield* Ref.get(capturedTurns);
        const targetTurn = turns.find((turn) => turn.threadId === targetThreadId);

        assert.deepEqual(
          targetProjection.runs.map((run) => [run.providerInstanceId, run.status]),
          [["codex", "completed"]],
        );
        assert.lengthOf(targetProjection.providerThreads, 1);
        assert.equal(targetProjection.providerThreads[0]?.driver, "codex");
        assert.isNull(targetProjection.providerThreads[0]?.forkedFrom);
        assert.deepEqual(
          targetProjection.contextTransfers.map((transfer) => [
            transfer.type,
            transfer.status,
            transfer.resolution?.strategy,
          ]),
          [["fork", "consumed", "portable_context"]],
        );
        assert.deepEqual(
          targetProjection.contextHandoffs.map((handoff) => handoff.strategy),
          ["full_thread_summary"],
        );
        assert.equal(
          targetProjection.runs[0]?.contextHandoffId,
          targetProjection.contextHandoffs[0]?.id,
        );
        assert.include(targetTurn?.text ?? "", "Context handoff (full_thread_summary):");
        assert.include(targetTurn?.text ?? "", sourcePrompt);
        assert.include(targetTurn?.text ?? "", "I will remember violet.");
        assert.include(targetTurn?.text ?? "", targetPrompt);
      }),
    ),
  );

  it.live(
    "a fork on another agent keeps its source's history when its first message is undone",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sourceThreadId = ThreadId.make("thread:undone-fork:source");
          const targetThreadId = ThreadId.make("thread:undone-fork:target");
          const cwd = yield* checkpointWorkspace("undone-fork");
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const rollbacks = yield* Ref.make<
            ReadonlyArray<readonly [ProviderDriverKind, number, boolean]>
          >([]);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilitiesV2,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              rollbacks,
            }),
            makeTestAdapter({
              instanceId: CLAUDE_MODEL_SELECTION.instanceId,
              driver: CLAUDE_DRIVER,
              capabilities: ClaudeProviderCapabilitiesV2,
              modelSelection: CLAUDE_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              rollbacks,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const send = Effect.fnUntraced(function* (
              id: ThreadId,
              text: string,
              modelSelection: ModelSelection,
            ) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`command:undone-fork:${text}`),
                threadId: id,
                messageId: MessageId.make(`message:undone-fork:${text}`),
                text,
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* waitForIdle(id);
              yield* worker.drain();
            });
            const undo = Effect.fnUntraced(function* (id: ThreadId, keptRuns: number) {
              const { checkpoints, runs } = yield* orchestrator.getThreadProjection(id);
              const target = checkpoints.find(
                (checkpoint) => (checkpoint.appRunOrdinal ?? 0) === keptRuns,
              )!;
              yield* orchestrator.dispatch({
                type: "checkpoint.rollback",
                commandId: CommandId.make(`command:undone-fork:undo:${id}:${runs.length}`),
                threadId: id,
                scopeId: target.scopeId,
                checkpointId: target.id,
                restoreFiles: false,
              });
              yield* worker.drain();
              yield* waitForUndo(id, keptRuns);
            });
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:undone-fork:create"),
              threadId: sourceThreadId,
              projectId,
              title: "Source",
              modelSelection: CLAUDE_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* send(sourceThreadId, "The release color is violet.", CLAUDE_MODEL_SELECTION);
            yield* orchestrator.dispatch({
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:undone-fork:fork"),
              sourceThreadId,
              targetThreadId,
              sourcePoint: { type: "latest_stable" },
              title: "Fork",
            });
            for (const text of ["Paint it.", "Print it.", "Post it."]) {
              if (text !== "Paint it.") yield* undo(targetThreadId, 0);
              yield* send(targetThreadId, text, CODEX_MODEL_SELECTION);
            }
            const sent = (yield* Ref.get(capturedTurns)).filter(
              (turn) => turn.threadId === targetThreadId,
            );
            assert.lengthOf(sent, 3);
            for (const [index, text] of ["Paint it.", "Print it.", "Post it."].entries()) {
              assert.lengthOf(sent[index]!.text.split("The release color is violet."), 2, text);
              for (const other of ["Paint it.", "Print it.", "Post it."])
                assert.equal(sent[index]!.text.includes(other), other === text, `${text} ${other}`);
            }

            // The same goes for a fork merged back into its source.
            yield* orchestrator.dispatch({
              type: "thread.merge_back",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:undone-fork:merge"),
              sourceThreadId: targetThreadId,
              targetThreadId: sourceThreadId,
              sourcePoint: { type: "latest_stable" },
            });
            yield* send(sourceThreadId, "Ship it.", CLAUDE_MODEL_SELECTION);
            yield* undo(sourceThreadId, 1);
            yield* send(sourceThreadId, "Ship it later.", CLAUDE_MODEL_SELECTION);
            const merged = (yield* Ref.get(capturedTurns))
              .filter((turn) => turn.threadId === sourceThreadId)
              .map((turn) => turn.text);
            assert.lengthOf(merged, 3);
            for (const text of merged.slice(1)) assert.include(text, "Post it.");
            assert.notInclude(merged[2], "Ship it.");
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "undone-fork",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live.each([
    ["codex", CODEX_MODEL_SELECTION, CODEX_DRIVER, CodexProviderCapabilitiesV2],
    ["claude", CLAUDE_MODEL_SELECTION, CLAUDE_DRIVER, ClaudeProviderCapabilitiesV2],
  ] as const)(
    "an undo to before %s's session was replaced starts another one from what stays",
    ([name, selection, driver, capabilities]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace(`undone-replacement-${name}`);
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const failResumeOnce = yield* Ref.make(false);
          const nativeThreadGeneration = yield* Ref.make(0);
          const rollbacks = yield* Ref.make<
            ReadonlyArray<readonly [ProviderDriverKind, number, boolean]>
          >([]);
          const rewoundTurns = yield* Ref.make<ReadonlyArray<ReadonlyArray<number>>>([]);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: selection.instanceId,
              driver,
              capabilities,
              modelSelection: selection,
              responseByRunOrdinal: {},
              capturedTurns,
              failResumeOnce,
              nativeThreadGeneration,
              rollbacks,
              rewoundTurns,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const send = Effect.fnUntraced(function* (ordinal: number) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`command:undone-replacement:${ordinal}`),
                threadId,
                messageId: MessageId.make(`message:undone-replacement:${ordinal}`),
                text: `Request ${ordinal}.`,
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* waitForIdle(threadId);
              yield* worker.drain();
              const turn = (yield* Ref.get(capturedTurns)).at(-1)!;
              return {
                nativeThreadId: turn.nativeThreadId,
                knows: [1, 2, 3, 4, 5, 6, 7].filter((each) =>
                  turn.text.includes(`Request ${each}.`),
                ),
              };
            });
            const undo = Effect.fnUntraced(function* (keptRuns: number) {
              const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
              const target = checkpoints.find(
                (checkpoint) => (checkpoint.appRunOrdinal ?? 0) === keptRuns,
              )!;
              yield* orchestrator.dispatch({
                type: "checkpoint.rollback",
                commandId: CommandId.make(
                  `command:undone-replacement:undo:${(yield* Ref.get(rollbacks)).length}:${keptRuns}`,
                ),
                threadId,
                scopeId: target.scopeId,
                checkpointId: target.id,
                restoreFiles: false,
              });
              yield* worker.drain();
              yield* waitForUndo(threadId, keptRuns);
              const { runs } = yield* orchestrator.getThreadProjection(threadId);
              return runs.filter((run) => run.status === "completed").map((run) => run.ordinal);
            });
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:undone-replacement:create"),
              threadId,
              projectId,
              title: "Undone replacement",
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            const first = yield* send(1);
            yield* send(2);
            // The session can't be opened again, as when its file is gone.
            const { providerThreads } = yield* orchestrator.getThreadProjection(threadId);
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("command:undone-replacement:detach"),
              threadId,
              providerSessionId: providerThreads[0]!.providerSessionId!,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            const replaced = yield* send(3);
            assert.deepEqual(replaced.knows, [1, 2, 3]);
            assert.notEqual(replaced.nativeThreadId, first.nativeThreadId);

            assert.deepEqual(yield* undo(2), [1, 2]);
            const edited = yield* send(4);
            assert.deepEqual(edited.knows, [1, 2, 4]);
            assert.notEqual(edited.nativeThreadId, replaced.nativeThreadId);
            // From there on it is an ordinary session again.
            const next = yield* send(5);
            assert.deepEqual(next, { nativeThreadId: edited.nativeThreadId, knows: [5] });

            // Twice without a message in between, and back to the very start.
            assert.deepEqual(yield* undo(1), [1]);
            const again = yield* send(6);
            assert.deepEqual(again.knows, [1, 6]);
            assert.deepEqual(yield* undo(1), [1]);
            assert.deepEqual(yield* undo(0), []);
            assert.deepEqual((yield* send(7)).knows, [7]);
            assert.deepEqual(
              (yield* Ref.get(rollbacks)).map(([, kept]) => kept),
              [0, 0, 0],
            );
            // Each session was asked only about the messages it had been given itself.
            assert.deepEqual(yield* Ref.get(rewoundTurns), [[3], [4, 5], [6]]);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: `undone-replacement-${name}`,
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live("resolves a same-provider Cursor fork with portable context", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sourceThreadId = ThreadId.make("thread:cursor-portable-fork:source");
        const targetThreadId = ThreadId.make("thread:cursor-portable-fork:target");
        const sourcePrompt = "Remember that the deployment marker is indigo.";
        const sourceResponse = "I will remember indigo.";
        const targetPrompt = "What deployment marker did we choose?";
        const cwd = yield* checkpointWorkspace("cursor-portable-fork");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("cursor"),
            driver: CURSOR_DRIVER,
            capabilities: CursorProviderCapabilitiesV2,
            modelSelection: CURSOR_MODEL_SELECTION,
            responseByRunOrdinal: {},
            responseByThreadId: {
              [sourceThreadId]: { 1: sourceResponse },
              [targetThreadId]: { 1: "The deployment marker is indigo." },
            },
            capturedTurns,
          }),
        ]);
        const commands = [
          {
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:cursor-portable-fork:create"),
            threadId: sourceThreadId,
            projectId,
            title: "Cursor portable fork source",
            modelSelection: CURSOR_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
          {
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:cursor-portable-fork:source"),
            threadId: sourceThreadId,
            messageId: MessageId.make("message:cursor-portable-fork:source"),
            text: sourcePrompt,
            attachments: [],
            modelSelection: CURSOR_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          },
          {
            type: "thread.fork",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:cursor-portable-fork:fork"),
            sourceThreadId,
            targetThreadId,
            sourcePoint: { type: "latest_stable" },
            title: "Cursor portable fork target",
          },
          {
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:cursor-portable-fork:target"),
            threadId: targetThreadId,
            messageId: MessageId.make("message:cursor-portable-fork:target"),
            text: targetPrompt,
            attachments: [],
            modelSelection: CURSOR_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          },
        ] satisfies ReadonlyArray<OrchestrationV2Command>;

        const targetProjection = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch(commands[0]!);
          yield* orchestrator.dispatch(commands[1]!);
          yield* waitForIdle(sourceThreadId);
          yield* orchestrator.dispatch(commands[2]!);
          yield* orchestrator.dispatch(commands[3]!);
          return yield* waitForIdle(targetThreadId);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "cursor-portable-fork",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
        const turns = yield* Ref.get(capturedTurns);
        const targetTurn = turns.find((turn) => turn.threadId === targetThreadId);

        assert.deepEqual(
          targetProjection.runs.map((run) => [run.providerInstanceId, run.status]),
          [["cursor", "completed"]],
        );
        assert.lengthOf(targetProjection.providerThreads, 1);
        assert.equal(targetProjection.providerThreads[0]?.driver, "cursor");
        assert.isNull(targetProjection.providerThreads[0]?.forkedFrom);
        assert.deepEqual(
          targetProjection.contextTransfers.map((transfer) => [
            transfer.type,
            transfer.status,
            transfer.resolution?.strategy,
          ]),
          [["fork", "consumed", "portable_context"]],
        );
        assert.deepEqual(
          targetProjection.contextHandoffs.map((handoff) => handoff.strategy),
          ["full_thread_summary"],
        );
        assert.include(targetTurn?.text ?? "", "Context handoff (full_thread_summary):");
        assert.include(targetTurn?.text ?? "", sourcePrompt);
        assert.include(targetTurn?.text ?? "", sourceResponse);
        assert.include(targetTurn?.text ?? "", targetPrompt);
      }),
    ),
  );

  it.live.each([false, true])(
    "switches providers while consuming a pending cross-provider merge-back (resume failure: %s)",
    (failResume) =>
      Effect.scoped(
        Effect.gen(function* () {
          const sourceThreadId = ThreadId.make("thread:cross-provider-merge:source");
          const forkThreadId = ThreadId.make("thread:cross-provider-merge:fork");
          const firstSourcePrompt = "Remember that the first source marker is amber.";
          const secondSourcePrompt = "Remember that the second source marker is violet.";
          const forkPrompt = "Remember that the fork marker is cobalt.";
          const mergePrompt = "Report all three remembered markers.";
          const cwd = yield* checkpointWorkspace("cross-provider-merge");
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: ProviderInstanceId.make("codex"),
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilitiesV2,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: {},
              responseByThreadId: {
                [sourceThreadId]: {
                  1: "I will remember amber.",
                  3: "The markers are amber, violet, and cobalt.",
                },
                [forkThreadId]: {
                  1: "I will remember cobalt.",
                },
              },
              capturedTurns,
              failResume,
            }),
            makeTestAdapter({
              instanceId: ProviderInstanceId.make("claudeAgent"),
              driver: CLAUDE_DRIVER,
              capabilities: ClaudeProviderCapabilitiesV2,
              modelSelection: CLAUDE_MODEL_SELECTION,
              responseByRunOrdinal: { 2: "I will remember violet." },
              capturedTurns,
            }),
          ]);
          const commands = [
            {
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:cross-provider-merge:create"),
              threadId: sourceThreadId,
              projectId,
              title: "Cross-provider merge source",
              modelSelection: CODEX_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            },
            {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:cross-provider-merge:first-source"),
              threadId: sourceThreadId,
              messageId: MessageId.make("message:cross-provider-merge:first-source"),
              text: firstSourcePrompt,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            },
            {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:cross-provider-merge:second-source"),
              threadId: sourceThreadId,
              messageId: MessageId.make("message:cross-provider-merge:second-source"),
              text: secondSourcePrompt,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            },
            {
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:cross-provider-merge:fork"),
              sourceThreadId,
              targetThreadId: forkThreadId,
              sourcePoint: { type: "latest_stable" },
              title: "Cross-provider merge fork",
            },
            {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:cross-provider-merge:fork-turn"),
              threadId: forkThreadId,
              messageId: MessageId.make("message:cross-provider-merge:fork-turn"),
              text: forkPrompt,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            },
            {
              type: "thread.merge_back",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:cross-provider-merge:merge"),
              sourceThreadId: forkThreadId,
              targetThreadId: sourceThreadId,
              sourcePoint: { type: "latest_stable" },
            },
            {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:cross-provider-merge:consume"),
              threadId: sourceThreadId,
              messageId: MessageId.make("message:cross-provider-merge:consume"),
              text: mergePrompt,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            },
          ] satisfies ReadonlyArray<OrchestrationV2Command>;

          const projection = yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* orchestrator.dispatch(commands[0]!);
            yield* orchestrator.dispatch(commands[1]!);
            yield* waitForIdle(sourceThreadId);
            yield* orchestrator.dispatch(commands[2]!);
            yield* waitForIdle(sourceThreadId);
            yield* orchestrator.dispatch(commands[3]!);
            yield* orchestrator.dispatch(commands[4]!);
            yield* waitForIdle(forkThreadId);
            yield* orchestrator.dispatch(commands[5]!);
            if (failResume) {
              // A persisted native ref that is not loaded in this process must
              // exercise resume rather than the session manager's warm cache.
              const beforeResume = yield* orchestrator.getThreadProjection(sourceThreadId);
              const codexThread = beforeResume.providerThreads.find(
                (thread) => thread.id === beforeResume.runs[0]?.providerThreadId,
              )!;
              yield* (yield* EventSink.EventSinkV2).write({
                events: [
                  {
                    id: EventId.make("unloaded-merge-target"),
                    type: "provider-thread.updated",
                    threadId: sourceThreadId,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...codexThread,
                      nativeThreadRef: {
                        ...codexThread.nativeThreadRef!,
                        nativeId: "unloaded-native-merge-target",
                      },
                    },
                  },
                ],
              });
            }
            yield* orchestrator.dispatch(commands[6]!);
            return yield* waitForIdle(sourceThreadId);
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "cross-provider-merge",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                layerRegistry,
              ),
            ),
          );
          const turns = yield* Ref.get(capturedTurns);
          const mergedTurn = turns.findLast(
            (turn) => turn.threadId === sourceThreadId && turn.driver === "codex",
          );
          const mergeTransfer = projection.contextTransfers.find(
            (transfer) => transfer.type === "merge_back",
          );

          if (failResume)
            assert.isAtLeast(
              projection.contextHandoffs.filter(
                (handoff) => handoff.targetRunId === projection.runs.at(-1)?.id,
              ).length,
              2,
            );
          assert.isDefined(mergedTurn);
          if (failResume)
            assert.notEqual(
              projection.providerThreads.find((thread) => thread.id === mergedTurn.providerThreadId)
                ?.nativeThreadRef?.nativeId,
              "unloaded-native-merge-target",
            );
          assert.include(mergedTurn.text, "Context handoff (full_thread_summary):");
          assert.include(mergedTurn.text, firstSourcePrompt);
          assert.include(mergedTurn.text, "I will remember amber.");
          assert.include(mergedTurn.text, secondSourcePrompt);
          assert.include(mergedTurn.text, "I will remember violet.");
          assert.include(mergedTurn.text, "Context handoff (merge_back / fork_delta_summary):");
          assert.include(mergedTurn.text, forkPrompt);
          assert.include(mergedTurn.text, "I will remember cobalt.");
          assert.include(mergedTurn.text, mergePrompt);
          assert.isDefined(mergeTransfer);
          assert.equal(mergeTransfer.status, "consumed");
          assert.equal(mergeTransfer.targetProviderInstanceId, "codex");
          assert.equal(mergeTransfer.resolution?.strategy, "fork_delta_context");
        }),
      ),
  );

  it.live("routes two custom instances of the same driver independently", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const personalThreadId = ThreadId.make("thread:custom-codex-personal");
        const workThreadId = ThreadId.make("thread:custom-codex-work");
        const personalSelection = {
          instanceId: ProviderInstanceId.make("codex_personal"),
          model: "gpt-5.4",
        } satisfies ModelSelection;
        const workSelection = {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5.4",
        } satisfies ModelSelection;
        const cwd = yield* checkpointWorkspace("custom-codex-instances");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: personalSelection.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: personalSelection,
            responseByRunOrdinal: { 1: "personal response" },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: workSelection.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: workSelection,
            responseByRunOrdinal: { 1: "work response" },
            capturedTurns,
          }),
        ]);

        const [personal, work] = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          for (const [targetThreadId, selection, suffix] of [
            [personalThreadId, personalSelection, "personal"],
            [workThreadId, workSelection, "work"],
          ] as const) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:custom-codex:${suffix}:create`),
              threadId: targetThreadId,
              projectId,
              title: `Custom Codex ${suffix}`,
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:custom-codex:${suffix}:message`),
              threadId: targetThreadId,
              messageId: MessageId.make(`message:custom-codex:${suffix}`),
              text: `${suffix} prompt`,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* waitForIdle(targetThreadId);
          }
          return yield* Effect.all([
            orchestrator.getThreadProjection(personalThreadId),
            orchestrator.getThreadProjection(workThreadId),
          ]);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "custom-codex-instances",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );

        assert.equal(personal.runs[0]?.providerInstanceId, personalSelection.instanceId);
        assert.equal(
          personal.providerSessions[0]?.providerInstanceId,
          personalSelection.instanceId,
        );
        assert.equal(work.runs[0]?.providerInstanceId, workSelection.instanceId);
        assert.equal(work.providerSessions[0]?.providerInstanceId, workSelection.instanceId);
        assert.notEqual(personal.providerSessions[0]?.id, work.providerSessions[0]?.id);
        assert.deepEqual(
          (yield* Ref.get(capturedTurns)).map((turn) => [turn.threadId, turn.text]),
          [
            [personalThreadId, "personal prompt"],
            [workThreadId, "work prompt"],
          ],
        );
      }),
    ),
  );
});
