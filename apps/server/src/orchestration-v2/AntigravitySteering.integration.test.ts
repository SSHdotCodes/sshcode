import { assert, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationV2Command,
  type ProviderReplayEntry,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";

import { driver, harness, instanceId, reply, request } from "./testkit/AntigravityReplayHarness.ts";
import { provideDeterministicTestRuntime } from "./testkit/DeterministicRuntime.ts";
import { runOrchestratorV2ProviderReplayScenario } from "./testkit/ProviderReplayHarness.ts";
import { materializeFixtureInput } from "./testkit/fixtures/shared.ts";

const update = (update: unknown, label?: string): ProviderReplayEntry => ({
  type: "emit_inbound",
  ...(label === undefined ? {} : { label }),
  frame: {
    kind: "notification",
    method: "session/update",
    params: { sessionId: "antigravity-session", update },
  },
});
const chunk = (text: string) =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

it.effect("delivers a queued message after Antigravity's native timer ends", () =>
  Effect.gen(function* () {
    const name = "antigravity-queue-during-timer";
    const cwd = yield* checkpointWorkspace(name);
    const transcript = yield* harness.decodeTranscript({
      provider: driver,
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: name,
      entries: [
        request("initialize"),
        reply("initialize", {
          protocolVersion: 1,
          agentInfo: { name: "agy", version: "1.5.16" },
          agentCapabilities: { loadSession: false },
          authMethods: [],
        }),
        request("session/new"),
        reply("session/new", {
          sessionId: "antigravity-session",
          modes: { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Full access" }] },
        }),
        request("session/prompt"),
        update({
          sessionUpdate: "tool_call",
          toolCallId: "timer",
          kind: "other",
          title: "Run schedule",
          status: "in_progress",
          rawInput: { DurationSeconds: 1800, Prompt: "Check progress" },
        }),
        update(
          { sessionUpdate: "tool_call_update", toolCallId: "timer", status: "completed" },
          "timer-fired",
        ),
        chunk("The timer fired."),
        reply("session/prompt", { stopReason: "end_turn" }),
        request("session/prompt"),
        chunk("I received the follow-up."),
        reply("session/prompt", { stopReason: "end_turn" }),
      ],
    });
    const materialized = yield* materializeFixtureInput({
      scenario: name,
      driver,
      modelSelection: { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL },
      fixtureInput: {
        steps: [
          { type: "message", text: "Check the rollouts in 30 minutes." },
          { type: "queue_message", text: "Check the relay too.", creationSource: "mobile" },
        ],
      },
    }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
    const threadId = materialized.projectionThreadIds[0]!;
    const result = yield* runOrchestratorV2ProviderReplayScenario(
      {
        name,
        transcript,
        commands: materialized.commands,
        steps: materialized.steps.flatMap((step) =>
          step.type === "dispatch" &&
          step.command.type === "message.dispatch" &&
          step.command.dispatchMode?.type === "queue_after_active"
            ? [step, { type: "release_replay_gate" as const, label: "timer-fired" }]
            : [step],
        ),
        projectionThreadIds: [threadId],
        runtimePolicyOverride: { cwd },
      },
      harness,
    ).pipe(provideDeterministicTestRuntime);
    const projection = result.projections.get(threadId)!;
    assert.deepEqual(
      projection.runs.map((run) => run.status),
      ["completed", "completed"],
    );
    const [firstRun, queuedRun] = projection.runs;
    assert.isDefined(firstRun);
    assert.isDefined(queuedRun);
    const queued = projection.turnItems.find(
      (item) => item.type === "user_message" && item.runId === queuedRun.id,
    );
    assert.include(queued, {
      status: "completed",
      inputIntent: "queued_turn",
      text: "Check the relay too.",
    });
    const timer = projection.turnItems.find((item) => item.nativeItemRef?.nativeId === "timer");
    assert.include(timer, { status: "completed", runId: firstRun.id });
    assert.deepEqual(projection.providerThreads[0]?.pendingBackgroundTasks, []);
  }).pipe(Effect.scoped),
);

it.effect.each(
  [false, true].flatMap((native) =>
    (["auto", "steer"] as const).map((intent) => ({ native, intent }) as const),
  ),
)(
  "delivers Antigravity $intent through its negotiated steering strategy (native=$native)",
  ({ native, intent }) =>
    Effect.gen(function* () {
      const name = `antigravity-steering-${intent}-${native}`;
      const cwd = yield* checkpointWorkspace(name);
      const transcript = yield* harness.decodeTranscript({
        provider: driver,
        protocol: "acp.ndjson-jsonrpc",
        version: "1",
        scenario: name,
        entries: [
          request("initialize"),
          reply("initialize", {
            protocolVersion: 1,
            agentCapabilities: { loadSession: false },
            authMethods: [],
            ...(native ? { _meta: { steering: { supported: true } } } : {}),
          }),
          request("session/new"),
          reply("session/new", {
            sessionId: "antigravity-session",
            modes: { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Full access" }] },
          }),
          request("session/prompt"),
          chunk("working"),
          ...(native
            ? [
                {
                  type: "expect_outbound" as const,
                  frame: {
                    kind: "request",
                    method: "_session/steering",
                    params: {
                      sessionId: "antigravity-session",
                      prompt: [{ type: "text", text: "new direction" }],
                      _meta: { steering: { idleBehavior: "promptRequired" } },
                    },
                  },
                },
                reply("_session/steering", { outcome: "injected" }),
                chunk("steered answer"),
                reply("session/prompt", { stopReason: "end_turn" }),
              ]
            : [
                {
                  type: "expect_outbound" as const,
                  frame: {
                    kind: "notification",
                    method: "session/cancel",
                    params: { sessionId: "antigravity-session" },
                  },
                },
                reply("session/prompt", { stopReason: "cancelled" }),
                request("session/prompt"),
                chunk("resent answer"),
                reply("session/prompt", { stopReason: "end_turn" }),
              ]),
        ],
      });
      const materialized = yield* materializeFixtureInput({
        scenario: name,
        driver,
        modelSelection: { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL },
        fixtureInput: {
          steps: [
            { type: "message", text: "original" },
            { type: "steer", text: "new direction", targetRunIndex: 1 },
          ],
        },
      }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
      const result = yield* runOrchestratorV2ProviderReplayScenario(
        {
          name,
          transcript,
          commands: materialized.commands.map((command) =>
            command.type === "message.dispatch" && command.text === "new direction"
              ? {
                  ...command,
                  deliveryIntent: intent,
                  dispatchMode: { type: "start_immediately" as const },
                }
              : command,
          ),
          steps: materialized.steps,
          projectionThreadIds: materialized.projectionThreadIds,
          runtimePolicyOverride: { cwd },
        },
        harness,
      ).pipe(provideDeterministicTestRuntime);
      const projection = result.projections.get(materialized.projectionThreadIds[0]!)!;
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed"],
      );
      assert.lengthOf(projection.attempts, native ? 1 : 2);
      assert.lengthOf(projection.providerTurns, native ? 1 : 2);
      assert.lengthOf(projection.providerSessions, 1);
      assert.lengthOf(projection.providerThreads, 1);
      assert.deepEqual(
        projection.messages
          .filter((message) => message.role === "user")
          .map((message) => message.text),
        ["original", "new direction"],
      );
      if (!native) assert.equal(projection.attempts[1]?.reason, "steering_restart");
    }).pipe(Effect.scoped),
);

it.effect.each(["follow-up", "absorbed", "between replies"] as const)(
  "orders an Antigravity mid-reply steer (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const name = "antigravity-mid-reply-steer-" + scenario.replace(" ", "-");
      const cwd = yield* checkpointWorkspace(name);
      const usage = update({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
      const transcript = yield* harness.decodeTranscript({
        provider: driver,
        protocol: "acp.ndjson-jsonrpc",
        version: "1",
        scenario: name,
        entries: [
          request("initialize"),
          reply("initialize", {
            protocolVersion: 1,
            agentInfo: { name: "agy", version: "1.5.16" },
            agentCapabilities: { loadSession: false },
            authMethods: [],
          }),
          request("session/new"),
          reply("session/new", {
            sessionId: "antigravity-session",
            modes: { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Full access" }] },
          }),
          request("session/prompt"),
          ...(scenario === "between replies"
            ? [chunk("The first check passed."), usage]
            : [
                update({
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: "Checking." },
                }),
              ]),
          request("session/prompt"),
          ...(scenario === "follow-up" ? [chunk("The first check passed."), usage] : []),
          chunk("Here is the second result."),
          usage,
          reply("session/prompt", { stopReason: "end_turn" }),
          reply("session/prompt", { stopReason: "end_turn" }),
        ],
      });
      const materialized = yield* materializeFixtureInput({
        scenario: name,
        driver,
        modelSelection: { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL },
        fixtureInput: {
          steps: [
            { type: "message", text: "original" },
            { type: "steer", text: "new direction", targetRunIndex: 1 },
          ],
        },
      }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
      const result = yield* runOrchestratorV2ProviderReplayScenario(
        {
          name,
          transcript,
          commands: materialized.commands.map((command) =>
            command.type === "message.dispatch" && command.text === "new direction"
              ? {
                  ...command,
                  deliveryIntent: "steer" as const,
                  dispatchMode: { type: "start_immediately" as const },
                }
              : command,
          ),
          steps: materialized.steps,
          projectionThreadIds: materialized.projectionThreadIds,
          runtimePolicyOverride: { cwd },
        },
        harness,
      ).pipe(provideDeterministicTestRuntime);
      const projection = result.projections.get(materialized.projectionThreadIds[0]!)!;
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed"],
      );
      const texts = projection.turnItems.flatMap((item) =>
        item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
      );
      assert.deepEqual(texts, [
        "original",
        ...(scenario === "absorbed" ? [] : ["The first check passed."]),
        "new direction",
        "Here is the second result.",
      ]);
      const steer = projection.turnItems.find(
        (item) => item.type === "user_message" && item.text === "new direction",
      );
      assert(steer?.type === "user_message");
      assert.equal(steer.status, "completed");
      assert.isUndefined(steer.steerDeliveryRunId);
    }),
);

// agy refuses a prompt sent while its running prompt waits for a permission answer.
it.effect("queues a monitor notice agy refused while an approval was pending", () =>
  Effect.gen(function* () {
    const name = "antigravity-refused-monitor-steer";
    const cwd = yield* checkpointWorkspace(name);
    const threadId = ThreadId.make(`thread:${name}`);
    const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL };
    const edit = {
      toolCallId: "edit",
      kind: "edit",
      title: "Edit script.py",
      status: "pending",
      locations: [{ path: "/other-workspace/script.py" }],
    };
    const transcript = yield* harness.decodeTranscript({
      provider: driver,
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: name,
      entries: [
        request("initialize"),
        reply("initialize", {
          protocolVersion: 1,
          agentInfo: { name: "agy", version: "1.5.13" },
          agentCapabilities: { loadSession: false },
          authMethods: [],
        }),
        request("session/new"),
        reply("session/new", {
          sessionId: "antigravity-session",
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Ask" }] },
        }),
        request("session/prompt"),
        update({ sessionUpdate: "tool_call", ...edit }),
        {
          type: "emit_inbound",
          frame: {
            kind: "request",
            method: "session/request_permission",
            params: {
              sessionId: "antigravity-session",
              toolCall: edit,
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
              ],
            },
          },
        },
        // The monitor notice steers in while the approval waits.
        request("session/prompt"),
        {
          type: "emit_inbound",
          label: "monitor-refused",
          frame: {
            kind: "response",
            method: "session/prompt",
            error: {
              code: -32603,
              message:
                "Can't add this prompt to session antigravity-session: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again",
            },
          },
        },
        {
          type: "expect_outbound",
          frame: { kind: "response", method: "session/request_permission", result: "<any>" },
        },
        update({ sessionUpdate: "tool_call_update", toolCallId: "edit", status: "completed" }),
        chunk("Edited the script."),
        reply("session/prompt", { stopReason: "end_turn" }),
        // The notice runs once, as the next turn.
        request("session/prompt"),
        chunk("Noted the stopped monitor."),
        reply("session/prompt", { stopReason: "end_turn" }),
      ],
    });
    const firstRunId = (yield* IdAllocator.IdAllocatorV2).derive.run({ threadId, ordinal: 1 });
    const command = (key: string) => CommandId.make(`command:${name}:${key}`);
    const notice = MessageId.make(`message:monitor:${name}`);
    const commands: ReadonlyArray<OrchestrationV2Command> = [
      {
        type: "thread.create",
        commandId: command("create"),
        threadId,
        projectId: ProjectId.make(`project:${name}`),
        title: name,
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      },
      {
        type: "message.dispatch",
        commandId: command("first"),
        threadId,
        messageId: MessageId.make(`message:${name}:first`),
        text: "Fix script.py in the other workspace.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      },
      {
        type: "message.dispatch",
        commandId: command("monitor"),
        threadId,
        messageId: notice,
        text: "Deploy watcher: exited with code 0",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Deploy watcher: exited with code 0",
        },
      },
    ];
    const [create, first, monitor] = commands;
    const result = yield* runOrchestratorV2ProviderReplayScenario(
      {
        name,
        transcript,
        commands,
        steps: [
          { type: "dispatch", command: create! },
          { type: "dispatch", command: first!, await: false, key: "first" },
          { type: "await_run_steerable", threadId, runId: firstRunId },
          {
            type: "await_run_turn_item",
            threadId,
            runId: firstRunId,
            itemType: "approval_request",
          },
          { type: "dispatch", command: monitor! },
          // Dispatch commits before the provider sees the notice. Keep the approval
          // pending until the replay peer has received and refused the steer.
          { type: "release_replay_gate", label: "monitor-refused" },
          {
            type: "respond_to_next_runtime_request",
            threadId,
            commandId: command("approve"),
            decision: "accept",
          },
          { type: "await", key: "first" },
          { type: "await_thread_idle", threadId },
        ],
        projectionThreadIds: [threadId],
        runtimePolicyOverride: { cwd },
      },
      harness,
    ).pipe(provideDeterministicTestRuntime);
    const projection = result.projections.get(threadId)!;
    assert.deepEqual(
      projection.runs.map((run) => run.status),
      ["completed", "completed"],
    );
    assert.equal(projection.runs[1]?.userMessageId, notice);
    assert.isUndefined(projection.providerTurns[0]?.steeringUnavailable);
    assert.deepEqual(
      projection.runtimeRequests.map((request) => request.status),
      ["resolved"],
    );
    assert.lengthOf(
      projection.messages.filter((message) => message.id === notice),
      1,
    );
    assert.isFalse(projection.turnItems.some((item) => item.status === "failed"));
  }).pipe(Effect.scoped, Effect.provide(IdAllocator.layer)),
);
