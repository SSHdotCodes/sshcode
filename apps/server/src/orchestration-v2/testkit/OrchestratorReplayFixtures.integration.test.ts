import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  byteCount,
  makeQualityCollector,
  volume,
} from "../../../../../scripts/lib/agentQuality.ts";
import { AgentQualityObserver, writeAgentQualityArtifact } from "./AgentQualityRecorder.ts";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import type {
  OrchestrationV2DomainEvent,
  ProviderReplayEntry,
  ProviderReplayTranscript,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { isObject } from "effect/Predicate";

import { ClaudeOrchestratorReplayHarness } from "../Adapters/ClaudeAdapterV2.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../Adapters/CodexAdapterV2.testkit.ts";
import { CursorOrchestratorReplayHarness } from "../Adapters/CursorAdapterV2.testkit.ts";
import { AcpRegistryOrchestratorReplayHarness } from "../Adapters/AcpRegistryAdapterV2.testkit.ts";
import { GrokOrchestratorReplayHarness } from "../Adapters/GrokAdapterV2.testkit.ts";
import { OpenCodeOrchestratorReplayHarness } from "../Adapters/OpenCodeAdapterV2.testkit.ts";
import {
  OPENCODE2_HTTP_PROTOCOL,
  OpenCode2OrchestratorReplayHarness,
} from "../Adapters/OpenCode2AdapterV2.testkit.ts";
import {
  materializeMuseReplayWorkspace,
  MuseOrchestratorReplayHarness,
} from "../Adapters/MuseAdapterV2.testkit.ts";
import { PiOrchestratorReplayHarness } from "../Adapters/PiAdapterV2.testkit.ts";
import { nativeContextState } from "../nativeContextState.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "./fixtures/index.ts";
import { messageRestartInput } from "./fixtures/message_steering/input.ts";
import {
  assertProviderNativeSubagentRootTurns,
  materializeFixtureInput,
  projectionFor,
  type OrchestratorFixtureInput,
  type ProviderOrchestratorReplayVariant,
} from "./fixtures/shared.ts";
import {
  runOrchestratorV2ProviderReplayScenario,
  type OrchestratorV2ProviderReplayHarness,
} from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  materializeMuseReplayAdapterChanges,
  materializeReplayTranscriptRuntimeInstructions,
} from "./ReplayRuntimeInstructions.ts";
import {
  materializeReplayTranscriptWorkspace,
  readProviderReplayTranscript,
} from "@t3tools/provider-testing/replayTranscript";

const readTranscript = Effect.fn("readOrchestratorReplayTranscript")(function* (file: URL) {
  return yield* readProviderReplayTranscript(file);
}, Effect.provide(NodeServices.layer));

function normalizeTestError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function transcriptEntriesThroughLabel(
  transcript: ProviderReplayTranscript,
  label: string | undefined,
): ProviderReplayTranscript {
  if (label === undefined) {
    return transcript;
  }
  const entryIndex = transcript.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === label,
  );
  if (entryIndex === -1) {
    throw new Error(`${transcript.scenario} is missing inbound transcript label ${label}.`);
  }
  return {
    ...transcript,
    entries: transcript.entries.slice(0, entryIndex + 1),
  };
}

function isStreamingAssistantEvent(event: OrchestrationV2DomainEvent): boolean {
  switch (event.type) {
    case "node.updated":
      return event.payload.kind === "assistant_message" && event.payload.status === "running";
    case "message.updated":
      return event.payload.role === "assistant" && event.payload.streaming;
    case "turn-item.updated":
      return event.payload.type === "assistant_message" && event.payload.streaming;
    default:
      return false;
  }
}

const runFixtureProvider = Effect.fn("runOrchestratorReplayFixture")(function* <
  Transcript extends ProviderReplayTranscript,
  Error,
>(input: {
  readonly fixtureName: string;
  readonly buildInput: () => OrchestratorFixtureInput;
  readonly driver: ProviderOrchestratorReplayVariant;
  readonly harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>;
  readonly transformTranscript?: (transcript: ProviderReplayTranscript) => ProviderReplayTranscript;
  readonly measure?: boolean;
}) {
  const recordedTranscript = yield* readTranscript(input.driver.transcriptFile);
  const rawTranscript = input.transformTranscript?.(recordedTranscript) ?? recordedTranscript;
  const replayTranscript = materializeMuseReplayAdapterChanges(
    materializeReplayTranscriptRuntimeInstructions(
      transcriptEntriesThroughLabel(rawTranscript, input.driver.transcriptEntriesThroughLabel),
      { driver: input.driver.driver, model: input.driver.modelSelection.model },
    ),
  );
  const fixtureInput = input.buildInput();
  const workspace = yield* checkpointWorkspace(input.fixtureName, fixtureInput.workspaceFiles);
  const transcript = yield* input.harness.decodeTranscript(
    input.driver.driver === "codex"
      ? materializeReplayTranscriptWorkspace(replayTranscript, workspace)
      : input.driver.driver === "muse"
        ? yield* materializeMuseReplayWorkspace(replayTranscript, workspace)
        : replayTranscript,
  );
  const materialized = yield* materializeFixtureInput({
    scenario: input.fixtureName,
    fixtureInput,
    driver: input.driver.driver,
    modelSelection: input.driver.modelSelection,
  }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
  const scenario = {
    name: `${input.fixtureName}/${input.driver.driver}`,
    transcript,
    commands: materialized.commands,
    steps: materialized.steps,
    projectionThreadIds: materialized.projectionThreadIds,
    runtimePolicyOverride: {
      ...input.driver.runtimePolicyOverride,
      cwd: workspace,
    },
  };
  const quality = makeQualityCollector();

  const result = yield* runOrchestratorV2ProviderReplayScenario(
    scenario,
    input.harness,
    input.driver.runContinuationWorker === true ? { runContinuationWorker: true } : {},
  ).pipe(
    Effect.provideService(AgentQualityObserver, quality.observe),
    provideDeterministicTestRuntime,
  );
  input.driver.assertOutput(result, transcript);
  assertProviderNativeSubagentRootTurns(result);
  const expectedAbsentWorkspacePaths = input.driver.expectedAbsentWorkspacePaths;
  if (expectedAbsentWorkspacePaths !== undefined) {
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const relativePath of expectedAbsentWorkspacePaths) {
        assert.isFalse(
          yield* fs.exists(path.join(workspace, relativePath)),
          `${input.fixtureName}/${input.driver.driver} must not create ${relativePath} in the replay workspace`,
        );
      }
    }).pipe(Effect.provide(NodeServices.layer));
  }
  assert.isFalse(
    result.domainEvents.some(isStreamingAssistantEvent),
    "buffered delivery must not persist streaming assistant artifacts",
  );
  const projectionThreadId = materialized.projectionThreadIds[0];
  assert.isDefined(projectionThreadId);
  const projection = result.projections.get(projectionThreadId);
  assert.isDefined(projection);
  const latestRun = projection.runs.at(-1);
  assert.deepEqual(latestRun?.modelSelection, input.driver.modelSelection);
  if (projection.runs.some((run) => run.status === "completed")) {
    const threadStartCheckpoint = projection.checkpoints.find(
      (checkpoint) => checkpoint.ordinalWithinScope === 0 && checkpoint.appRunOrdinal === null,
    );
    assert.isDefined(
      threadStartCheckpoint,
      "completed threads must retain an addressable thread-start checkpoint",
    );
    assert.equal(threadStartCheckpoint.status, "ready");
  }
  const projections = [...result.projections.values()];
  const nodes = new Map(
    projections.flatMap((projection) => projection.nodes.map((node) => [node.id, node] as const)),
  );
  const turns = new Set(
    projections.flatMap((projection) => projection.providerTurns.map((turn) => turn.id)),
  );
  const toolCalls = [...nodes.values()].filter(
    (node) => node.kind === "tool_call" || node.kind === "subagent" || node.kind === "todo_list",
  );
  const serverMessages = projections.flatMap((projection) =>
    projection.messages.filter((message) => message.notification !== undefined),
  );
  const measuredContent = quality.snapshot({
    wakes: serverMessages.map((message) => message.text),
    notifications: projections.flatMap((projection) =>
      projection.turnItems.flatMap((item) =>
        item.type === "notification" ? [item.detail ?? item.summary] : [],
      ),
    ),
  });
  if (input.measure)
    assert.isAbove(
      measuredContent.total.bytes,
      0,
      "Each prompt replay must observe actual agent content, including wildcard expectations.",
    );
  if (input.measure && input.driver.driver === "claudeAgent")
    assert.isAbove(
      Number(measuredContent.content.instructions?.bytes ?? 0),
      0,
      "Claude's raw system append must be measured before legacy replay options strip it.",
    );
  // Tool results quote the replay's temporary workspace, whose path is as long as the
  // TMPDIR of whoever runs the gate: one run measured the same results 217 bytes larger.
  const withoutWorkspacePath = (text: string) =>
    text.replaceAll(`/private${workspace}`, "/workspace").replaceAll(workspace, "/workspace");
  if (input.measure)
    yield* Effect.promise(() =>
      writeAgentQualityArtifact(`replay-${input.fixtureName}-${input.driver.driver}`, {
        scenario: `${input.fixtureName}/${input.driver.driver}`,
        provider: input.driver.driver,
        protocol: transcript.protocol,
        ...measuredContent,
        turns: turns.size,
        toolCalls: toolCalls.length,
        toolFailures: toolCalls.filter((node) => node.status === "failed").length,
        persistedNotificationPayloads: volume(
          serverMessages.reduce((total, message) => total + byteCount(message.text), 0),
        ),
        providerNativeToolResults: volume(
          projections
            .flatMap((projection) => projection.turnItems)
            .reduce(
              (total, item) =>
                total +
                (item.type === "dynamic_tool" && item.output !== undefined
                  ? byteCount(withoutWorkspacePath(JSON.stringify(item.output)))
                  : item.type === "command_execution" && item.output !== undefined
                    ? byteCount(withoutWorkspacePath(item.output))
                    : 0),
              0,
            ),
        ),
      }),
    );
  return result;
});

function runFixtureProviderWithRegisteredHarness(input: {
  readonly fixtureName: string;
  readonly buildInput: () => OrchestratorFixtureInput;
  readonly driver: ProviderOrchestratorReplayVariant;
  readonly transformTranscript?: (transcript: ProviderReplayTranscript) => ProviderReplayTranscript;
  readonly measure?: boolean;
}) {
  switch (input.driver.driver) {
    case "codex":
      return runFixtureProvider({
        ...input,
        harness: CodexOrchestratorReplayHarness,
      }).pipe(Effect.mapError(normalizeTestError), Effect.scoped);
    case "claudeAgent":
      return runFixtureProvider({
        ...input,
        harness: ClaudeOrchestratorReplayHarness,
      }).pipe(Effect.mapError(normalizeTestError), Effect.scoped);
    case "cursor":
      return runFixtureProvider({
        ...input,
        harness: CursorOrchestratorReplayHarness,
      }).pipe(Effect.mapError(normalizeTestError), Effect.scoped);
    case "grok":
      return runFixtureProvider({
        ...input,
        harness: GrokOrchestratorReplayHarness,
      }).pipe(Effect.mapError(normalizeTestError), Effect.scoped);
    case "acpRegistry":
      return runFixtureProvider({
        ...input,
        harness: AcpRegistryOrchestratorReplayHarness,
      }).pipe(Effect.mapError(normalizeTestError), Effect.scoped);
    case "opencode":
      // One driver, two runtimes: the transcript's protocol says which one recorded it.
      return readTranscript(input.driver.transcriptFile).pipe(
        Effect.flatMap((transcript) =>
          transcript.protocol === OPENCODE2_HTTP_PROTOCOL
            ? runFixtureProvider({ ...input, harness: OpenCode2OrchestratorReplayHarness })
            : runFixtureProvider({ ...input, harness: OpenCodeOrchestratorReplayHarness }),
        ),
        Effect.mapError(normalizeTestError),
        Effect.scoped,
      );
    case "pi":
      return runFixtureProvider({
        ...input,
        harness: PiOrchestratorReplayHarness,
      }).pipe(Effect.mapError(normalizeTestError), Effect.scoped);
    case "muse":
      return runFixtureProvider({
        ...input,
        harness: MuseOrchestratorReplayHarness,
      }).pipe(Effect.mapError(normalizeTestError), Effect.scoped);
    default:
      return Effect.die(
        new Error(`No replay harness registered for provider ${input.driver.driver}.`),
      );
  }
}

describe("orchestrator replay fixtures", () => {
  beforeAll(() =>
    writeAgentQualityArtifact(
      "expected-scenarios",
      ORCHESTRATOR_REPLAY_FIXTURES.flatMap((fixture) =>
        fixture.name === "grok_auto_blocked_command"
          ? []
          : fixture.providers.map((provider) => `${fixture.name}/${provider.driver}`),
      ),
    ),
  );
  it.effect.each(
    ORCHESTRATOR_REPLAY_FIXTURES.flatMap((fixture) =>
      fixture.providers.map(
        (provider) => [fixture.name, provider.driver, fixture, provider] as const,
      ),
    ),
  )("runs %s/%s through OrchestratorV2 using deterministic replay", ([, , fixture, provider]) =>
    runFixtureProviderWithRegisteredHarness({
      fixtureName: fixture.name,
      buildInput: provider.buildInput ?? fixture.buildInput,
      driver: provider,
      measure: true,
    }),
  );

  it.effect("persists one complete Codex reply when its stream reconnects", () =>
    Effect.gen(function* () {
      const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find(({ name }) => name === "simple")!;
      const driver = fixture.providers.find(({ driver }) => driver === "codex")!;
      const result = yield* runFixtureProviderWithRegisteredHarness({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.flatMap((entry): ReadonlyArray<ProviderReplayEntry> => {
            if (
              entry.type !== "emit_inbound" ||
              entry.label !== "item/started" ||
              !isObject(entry.frame)
            )
              return [entry];
            const params = entry.frame.params;
            if (!isObject(params) || !isObject(params.item) || params.item.type !== "agentMessage")
              return [entry];
            const { threadId, turnId } = params;
            return [
              {
                ...entry,
                frame: {
                  ...entry.frame,
                  params: { ...params, item: { ...params.item, id: "abandoned" } },
                },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "item/agentMessage/delta",
                  params: { threadId, turnId, itemId: "abandoned", delta: "Incomplete" },
                },
              },
              {
                type: "emit_inbound",
                frame: {
                  method: "error",
                  params: {
                    threadId,
                    turnId,
                    willRetry: true,
                    error: {
                      message: "Reconnecting... 1/5",
                      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
                    },
                  },
                },
              },
              entry,
            ];
          }),
        }),
      });
      const projection = projectionFor(result, fixture.name);
      assert.deepEqual(
        projection.messages
          .filter((message) => message.role === "assistant")
          .map((message) => message.text),
        ["fixture simple ok"],
      );
      const replies = projection.turnItems.filter((item) => item.type === "assistant_message");
      assert.sameDeepMembers(
        replies.map((item) => [item.text, item.status, item.streaming]),
        [
          ["", "cancelled", false],
          ["fixture simple ok", "completed", false],
        ],
      );
    }),
  );

  it.effect.each([true, false])("recovers a Codex prompt after Stop (received: %s)", (received) =>
    Effect.gen(function* () {
      const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find(({ name }) => name === "turn_interrupt")!;
      const driver = fixture.providers.find(({ driver }) => driver === "codex")!;
      const result = yield* runFixtureProviderWithRegisteredHarness({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.filter(
            (entry) =>
              received ||
              entry.type !== "emit_inbound" ||
              (entry.label !== "item/started" && entry.label !== "item/completed"),
          ),
        }),
      });
      const projection = [...result.projections.values()][0]!;
      const stopped = projection.runs[0]!;
      const providerThread = projection.providerThreads[0]!;
      assert.equal(projection.providerTurns[0]?.promptDropped, received ? undefined : true);
      // The same native session's next send uses this selection to build its recovery handoff.
      const next = nativeContextState({
        projection,
        providerThread,
        nativeThreadId: providerThread.nativeThreadRef?.nativeId,
        run: { ...stopped, ordinal: stopped.ordinal + 1 },
      });
      assert.deepEqual([...next.missedRunIds], received ? [] : [stopped.id]);
    }),
  );

  const steeringFixture = ORCHESTRATOR_REPLAY_FIXTURES.find(
    (fixture) => fixture.name === "message_steering",
  );
  const cursorSteeringProvider = steeringFixture?.providers.find(
    (provider) => provider.driver === "cursor",
  );
  if (cursorSteeringProvider !== undefined) {
    it.effect("executes explicit Cursor restart_active through the recorded SDK boundary", () =>
      runFixtureProviderWithRegisteredHarness({
        fixtureName: "message_steering",
        buildInput: messageRestartInput,
        driver: cursorSteeringProvider,
      }),
    );
  }

  // A later OpenCode may change an execution start's shape; the client then
  // reads it as `unreadable.execution.started`. A subagent's turn and a
  // background follow-up must still start from it.
  it.effect.each(
    (
      [
        ["opencode2_subagent", "session.execution.started.2"],
        ["opencode2_background", "session.execution.started.3"],
      ] as const
    ).flatMap(([fixtureName, label]) => {
      const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find(
        (candidate) => candidate.name === fixtureName,
      );
      const provider = fixture?.providers[0];
      return fixture === undefined || provider === undefined
        ? []
        : [[fixtureName, label, fixture, provider] as const];
    }),
  )(
    "runs %s when %s is an execution start this build cannot decode",
    ([fixtureName, label, fixture, provider]) =>
      runFixtureProviderWithRegisteredHarness({
        fixtureName,
        buildInput: fixture.buildInput,
        driver: provider,
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.map((entry) =>
            entry.type === "emit_inbound" && entry.label === label
              ? undecodableEvent(entry)
              : entry,
          ),
        }),
      }),
  );

  // A background subagent opens a WebFetch or Write, then stops without
  // returning its result. The continuation that drains the stop must leave the
  // child's tool row and node terminal, whether the call opened before the
  // root settled or while it was idle.
  const afterRootFixture = ORCHESTRATOR_REPLAY_FIXTURES.find(
    (candidate) => candidate.name === "claude_background_subagent_after_root",
  );
  const afterRootProvider = afterRootFixture?.providers[0];
  if (afterRootFixture !== undefined && afterRootProvider !== undefined) {
    const OPEN_TOOL_ID = "toolu_01QDa5jV5g1H9h6QyDfeJohD";
    const SUBAGENT_TASK_ID = "a2995bfced8019363";

    const moveOpenToolBeforeRootResult = (
      move: boolean,
      entries: ReadonlyArray<ProviderReplayEntry>,
    ): ReadonlyArray<ProviderReplayEntry> => {
      if (!move) return entries;
      const toolIndex = entries.findIndex(
        (entry) =>
          entry.type === "emit_inbound" &&
          (entry.frame as Record<string, any>).message?.content?.[0]?.id === OPEN_TOOL_ID,
      );
      const resultIndex = entries.findIndex(
        (entry) => entry.type === "emit_inbound" && entry.label === "result",
      );
      if (toolIndex < 0 || resultIndex < 0) throw new Error("transcript shape changed");
      const toolEntry = entries[toolIndex]!;
      const rest = entries.filter((_, index) => index !== toolIndex);
      return [...rest.slice(0, resultIndex), toolEntry, ...rest.slice(resultIndex)];
    };
    // A subagent's foreground Bash run during the root's turn is tailed like a
    // root call's, so the child's command row streams live.
    const SUBAGENT_BASH_ID = "toolu_01JMN3SSQCHzUTNua9AWdkiH";
    it.effect("streams a subagent's foreground Bash output live during the root turn", () =>
      runFixtureProviderWithRegisteredHarness({
        fixtureName: afterRootFixture.name,
        buildInput: afterRootFixture.buildInput,
        driver: {
          ...afterRootProvider,
          assertOutput: (result) => {
            const childThreadId = projectionFor(result, afterRootFixture.name).subagents[0]
              ?.childThreadId;
            assert.exists(childThreadId);
            const command = result.projections
              .get(childThreadId)
              ?.turnItems.find(
                (item) =>
                  item.type === "command_execution" &&
                  JSON.stringify(item.input).includes("SUB_DONE_1"),
              );
            assert.exists(command);
            const streamed = result.commandOutput?.get(command.id);
            assert.exists(streamed, "the subagent's command must stream its output");
            assert.include(streamed.output.text, "SUB_DONE_1");
          },
        },
        transformTranscript: (transcript) => {
          const isBashFrame = (entry: ProviderReplayEntry) => {
            if (entry.type !== "emit_inbound") return false;
            const frame = entry.frame as Record<string, any>;
            return (
              frame.message?.content?.[0]?.id === SUBAGENT_BASH_ID ||
              frame.message?.content?.[0]?.tool_use_id === SUBAGENT_BASH_ID ||
              (frame.type === "system" && frame.tool_use_id === SUBAGENT_BASH_ID)
            );
          };
          // Recorded without the structured result the replay writes output files from.
          const bashFrames = transcript.entries.filter(isBashFrame).map((entry) => {
            const frame = (entry as { readonly frame: Record<string, any> }).frame;
            return frame.type === "user"
              ? {
                  ...entry,
                  frame: { ...frame, tool_use_result: { stdout: "SUB_DONE_1\n", stderr: "" } },
                }
              : entry;
          });
          const rest = transcript.entries.filter((entry) => !isBashFrame(entry));
          const resultIndex = rest.findIndex(
            (entry) => entry.type === "emit_inbound" && entry.label === "result",
          );
          assert.lengthOf(bashFrames, 4, "transcript shape changed");
          assert.isAtLeast(resultIndex, 0, "transcript shape changed");
          return {
            ...transcript,
            entries: [...rest.slice(0, resultIndex), ...bashFrames, ...rest.slice(resultIndex)],
          };
        },
      }),
    );

    it.effect.each(
      (["WebFetch", "Write"] as const).flatMap((tool) =>
        (["before root settles", "while root is idle"] as const).flatMap((opens) =>
          (["stopped", "failed"] as const).map((status) => [tool, opens, status] as const),
        ),
      ),
    )(
      "ends a background subagent's open %s (opened %s) when its notification is %s",
      ([tool, opens, notificationStatus]) =>
        runFixtureProviderWithRegisteredHarness({
          fixtureName: afterRootFixture.name,
          buildInput: afterRootFixture.buildInput,
          driver: {
            ...afterRootProvider,
            assertOutput: (result) => {
              const parent = projectionFor(result, afterRootFixture.name);
              assert.deepEqual(
                parent.runs.map((run) => run.status),
                ["completed", "completed"],
              );
              const subagent = parent.subagents[0];
              assert.equal(
                subagent?.status,
                notificationStatus === "stopped" ? "cancelled" : "failed",
              );
              const childThreadId = subagent?.childThreadId;
              assert.exists(childThreadId);
              const child = result.projections.get(childThreadId);
              assert.exists(child);
              const fetches = child.turnItems.filter(
                (item) => item.type === (tool === "WebFetch" ? "web_search" : "file_change"),
              );
              assert.lengthOf(fetches, 1, `the ${tool} reached the child thread`);
              // The stored tool row and every child node end terminal.
              assert.deepEqual(
                {
                  openTool: fetches.map((item) => item.status),
                  openChildNodes: child.nodes
                    .filter(
                      (node) =>
                        node.status === "running" ||
                        node.status === "pending" ||
                        node.status === "waiting",
                    )
                    .map((node) => `${node.kind}:${node.status}`),
                },
                {
                  openTool: [notificationStatus === "stopped" ? "interrupted" : "failed"],
                  openChildNodes: [],
                },
              );
            },
          },
          transformTranscript: (transcript) => ({
            ...transcript,
            entries: moveOpenToolBeforeRootResult(
              opens === "before root settles",
              transcript.entries.flatMap((entry): ReadonlyArray<ProviderReplayEntry> => {
                if (entry.type !== "emit_inbound") return [entry];
                const frame = entry.frame as Record<string, any>;
                // The subagent's second step becomes a call that never returns.
                if (
                  frame.type === "assistant" &&
                  frame.message?.content?.[0]?.id === OPEN_TOOL_ID
                ) {
                  return [
                    {
                      ...entry,
                      frame: {
                        ...frame,
                        message: {
                          ...frame.message,
                          content: [
                            {
                              ...frame.message.content[0],
                              name: tool,
                              input:
                                tool === "WebFetch"
                                  ? { url: "https://example.com", prompt: "Summarize" }
                                  : { file_path: "notes.txt", content: "SUB_DONE_2" },
                            },
                          ],
                        },
                      },
                    },
                  ];
                }
                // Drop the Bash background task, the tool result, and the final report.
                if (
                  (frame.type === "system" &&
                    (frame.subtype === "task_started" || frame.subtype === "task_notification") &&
                    frame.tool_use_id === OPEN_TOOL_ID) ||
                  (frame.type === "user" &&
                    frame.message?.content?.[0]?.tool_use_id === OPEN_TOOL_ID) ||
                  (frame.type === "assistant" &&
                    frame.parent_tool_use_id !== null &&
                    frame.message?.content?.[0]?.text === "SUB_FINAL_REPORT")
                ) {
                  return [];
                }
                if (frame.type === "system" && frame.subtype === "task_updated") {
                  return [
                    {
                      ...entry,
                      frame: {
                        ...frame,
                        patch: {
                          ...frame.patch,
                          status: notificationStatus === "stopped" ? "killed" : "failed",
                        },
                      },
                    },
                  ];
                }
                if (
                  frame.type === "system" &&
                  frame.subtype === "task_notification" &&
                  frame.task_id === SUBAGENT_TASK_ID
                ) {
                  return [{ ...entry, frame: { ...frame, status: notificationStatus } }];
                }
                return [entry];
              }),
            ),
          }),
        }),
    );
  }
});

/** The same event with an envelope this build cannot decode, as a newer OpenCode may send. */
function undecodableEvent(entry: ProviderReplayEntry): ProviderReplayEntry {
  if (entry.type !== "emit_inbound") return entry;
  const frame = entry.frame as { readonly event: Record<string, unknown> };
  return { ...entry, frame: { ...frame, event: { ...frame.event, durable: "not-an-envelope" } } };
}
