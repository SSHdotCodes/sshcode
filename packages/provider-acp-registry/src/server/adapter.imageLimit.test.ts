import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderThread,
  type ProviderTurnId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AcpRegistrySettings } from "../settings.ts";
import { makeAcpRegistryAdapterV2 } from "./adapter.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";

const imageLimit = {
  code: -32603,
  message:
    'API error occurred: Status 400. Body: {"object":"error","message":"Total number of images exceeds the maximum allowed of 8.","code":"3051","raw_status_code":400}',
};
const failureSummary =
  "This chat exceeds Mistral’s 8-image limit, so remove images or start a new chat, then try again.";
const attemptedRecoverySummary =
  "SSHCode couldn’t recover from Mistral’s 8-image limit, so start a new chat with fewer images.";
const notice = "Mistral’s 8-image limit was reached. Continued with text history.";
const decodeSettings = Schema.decodeUnknownEffect(AcpRegistrySettings);

const fakeVibe = String.raw`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [trace, scenario] = process.argv.slice(2);
let sessions = 0;
let prompts = 0;
const configs = (currentValue) => [{
  id: "model", name: "Model", category: "model", type: "select", currentValue,
  options: [{ value: "vibe-default", name: "Default" }, { value: "glm-5-4", name: "GLM 5.4" }],
}];
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(trace, JSON.stringify({ method, params }) + "\n");
  if (id === undefined) continue;
  const ok = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      ok({ protocolVersion: 1, agentCapabilities: {
        loadSession: true, promptCapabilities: { image: true },
        sessionCapabilities: { close: {} },
      } });
      break;
    case "session/new":
      sessions++;
      if (sessions > 1 && scenario === "setup-fails") {
        send({ id, error: { code: -32603, message: "Native startup failed" } });
      } else {
        ok({ sessionId: "vibe-" + sessions, configOptions: configs("vibe-default") });
      }
      break;
    case "session/set_config_option":
      if (params.sessionId === "vibe-2" && scenario === "model-setup-fails") {
        send({ id, error: { code: -32602, message: "The replacement session cannot select that model" } });
      } else {
        ok({ configOptions: configs(params.value) });
      }
      break;
    case "session/load":
      ok({ configOptions: configs("vibe-default") });
      break;
    case "session/prompt":
      prompts++;
      if (prompts === 1 && scenario === "sampling") {
        send({ id, error: { code: -32603, message: 'Status 400. Body: {"message":"This model does not support temperature.","code":"3051"}' } });
      } else if (prompts === 1 && scenario === "different-cap") {
        send({ id, error: { code: -32603, message: "Total number of images exceeds the maximum allowed of 12." } });
      } else if (prompts === 2 && scenario === "rate-limited") {
        send({ id, error: { code: -31001, message: "Rate limit exceeded for model glm-5-4" } });
      } else if (prompts === 2 && scenario === "auth-expired") {
        send({ id, error: { code: -32000, message: "Authentication required: OAuth token expired" } });
      } else if (prompts === 2 && scenario === "refused") {
        ok({ stopReason: "refusal" });
      } else if (prompts === 1 || scenario === "cap-again") {
        send({ id, error: ${JSON.stringify(imageLimit)} });
      } else {
        send({ method: "session/update", params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I can see the image." } },
        } });
        ok({ stopReason: "end_turn" });
      }
      break;
    case "session/close":
      ok({});
      break;
    default:
      send({ id, error: { code: -32601, message: "Unexpected method " + method } });
  }
}
`;

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const runScenario = Effect.fnUntraced(function* (
  scenario:
    | "recovered"
    | "sampling"
    | "different-cap"
    | "cap-again"
    | "setup-fails"
    | "another-agent"
    | "rate-limited"
    | "auth-expired"
    | "refused"
    | "stop-before-resend"
    | "model-setup-fails"
    | "slash-command",
  request = "Describe the screenshot.",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const scriptPath = path.join(host.paths.stateDir, "fake-vibe.mjs");
  const tracePath = path.join(host.paths.stateDir, "acp.jsonl");
  yield* fs.writeFileString(scriptPath, fakeVibe);
  const instanceId = ProviderInstanceId.make("acpRegistry_test_vibe");
  const threadId = ThreadId.make("image-limit-thread");
  const modelSelection = { instanceId, model: "glm-5-4" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    cwd: host.paths.stateDir,
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  const adapter = yield* makeAcpRegistryAdapterV2({
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings: yield* decodeSettings({
      agentId: scenario === "another-agent" ? "another-agent" : "mistral-vibe",
    }),
    environment: {},
  }).pipe(
    Effect.provide(
      Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
        resolve: () =>
          Effect.succeed({
            distribution: "local",
            spawn: { command: process.execPath, args: [scriptPath, tracePath, scenario] },
          }),
      }),
    ),
  );
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("image-limit-session"),
    modelSelection,
    runtimePolicy,
  });
  const initialThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
  const image = {
    type: "image",
    id: "screenshot.png",
    name: "screenshot.png",
    mimeType: "image/png",
    sizeBytes: 3,
  } as const;
  yield* fs.writeFile(path.join(host.paths.attachmentsDir, image.id), new Uint8Array([1, 2, 3]));
  const now = yield* DateTime.now;
  const historyRequested = yield* Deferred.make<void>();
  const releaseHistory = yield* Deferred.make<void>();
  const readHistory =
    scenario === "stop-before-resend"
      ? Deferred.succeed(historyRequested, undefined).pipe(
          Effect.andThen(Deferred.await(releaseHistory)),
        )
      : Effect.void;

  const start = (providerThread: OrchestrationV2ProviderThread, ordinal: number) =>
    session.startTurn({
      threadId,
      providerThread,
      modelSelection,
      runtimePolicy,
      appThread: {
        id: threadId,
        projectId: ProjectId.make("image-limit-project"),
        createdBy: "user",
        creationSource: "web",
        title: "Image limit",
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
      runId: RunId.make(`image-limit-run-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`image-limit-attempt-${ordinal}`),
      rootNodeId: NodeId.make(`image-limit-root-${ordinal}`),
      message: {
        messageId: MessageId.make(`image-limit-message-${ordinal}`),
        text: scenario === "slash-command" ? "/review" : ordinal === 1 ? request : "Tell me more.",
        attachments: ordinal === 1 ? [image] : [],
        createdBy: "user",
        creationSource: "web",
      },
      recoveryHistory: readHistory.pipe(
        Effect.as([
          {
            role: "user",
            text: "Remember QUARTZ.",
            threadId,
            runId: null,
            itemId: TurnItemId.make("earlier-message"),
            providerThreadId: providerThread.id,
            status: "completed",
            kind: "user_message",
          },
        ] as const),
      ),
    });
  const runningTurn = yield* Deferred.make<ProviderTurnId>();
  const eventsThroughTerminal = session.events.pipe(
    Stream.takeUntil((event) => event.type === "turn.terminal"),
    Stream.tap((event) =>
      event.type === "provider_turn.updated" && event.providerTurn.status === "running"
        ? Deferred.succeed(runningTurn, event.providerTurn.id)
        : Effect.void,
    ),
    Stream.runCollect,
  );
  yield* start(initialThread, 1);
  const first = yield* scenario === "stop-before-resend"
    ? Effect.gen(function* () {
        const collecting = yield* eventsThroughTerminal.pipe(Effect.forkChild);
        const providerTurnId = yield* Deferred.await(runningTurn);
        yield* Deferred.await(historyRequested);
        yield* session.interruptTurn({ providerTurnId, providerThread: initialThread });
        const events = yield* Fiber.join(collecting);
        yield* Deferred.succeed(releaseHistory, undefined);
        yield* start(initialThread, 2);
        const followUp = yield* eventsThroughTerminal;
        expect(followUp.at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
        return events;
      })
    : eventsThroughTerminal;
  if (scenario === "recovered") {
    const binding = first.findLast((event) => event.type === "provider_thread.updated");
    expect(binding?.providerThread.nativeThreadRef?.nativeId).toBe("vibe-2");
    if (binding === undefined) return yield* Effect.die("No provider thread binding");
    yield* start(binding.providerThread, 2);
    const followUp = yield* eventsThroughTerminal;
    expect(followUp.at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
  } else if (scenario === "model-setup-fails") {
    yield* start(initialThread, 2);
    const followUp = yield* eventsThroughTerminal;
    expect(followUp.at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
  }
  const trace = (yield* fs.readFileString(tracePath))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return { first, trace, initialThread };
});

describe("Mistral Vibe image-limit recovery", () => {
  it.effect("does not resend a request refused for sampling under the same 3051 code", () =>
    Effect.gen(function* () {
      const { first, trace } = yield* runScenario("sampling");
      expect(trace.filter((frame) => frame.method === "session/new")).toHaveLength(1);
      expect(trace.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
      expect(first.at(-1)).toMatchObject({
        type: "turn.terminal",
        status: "failed",
        failure: { message: expect.stringContaining("temperature") },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("recovers using the model's reported image cap even without a code", () =>
    Effect.gen(function* () {
      const { first, trace } = yield* runScenario("different-cap");
      expect(first.at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
      expect(trace.filter((frame) => frame.method === "session/prompt")).toHaveLength(2);
      expect(first).toContainEqual(
        expect.objectContaining({
          type: "turn_item.updated",
          turnItem: expect.objectContaining({
            type: "system_notice",
            message: expect.stringContaining("12-image limit"),
          }),
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "closes an unused replacement when its configuration fails and reloads the original",
    () =>
      Effect.gen(function* () {
        const { first, trace } = yield* runScenario("model-setup-fails");
        expect(first.at(-1)).toMatchObject({
          type: "turn.terminal",
          status: "failed",
          failure: { code: "3051" },
        });
        expect(trace.filter((frame) => frame.method === "session/close")).toEqual([
          { method: "session/close", params: { sessionId: "vibe-2" } },
        ]);
        expect(
          trace
            .filter((frame) => frame.method === "session/load")
            .map((frame) => frame.params.sessionId),
        ).toEqual(["vibe-1"]);
        expect(
          trace
            .filter((frame) => frame.method === "session/prompt")
            .map((frame) => frame.params.sessionId),
        ).toEqual(["vibe-1", "vibe-1"]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops cleanly while the recovery history is still being read", () =>
    Effect.gen(function* () {
      const { first, trace } = yield* runScenario("stop-before-resend");
      expect(first.at(-1)).toMatchObject({
        type: "turn.terminal",
        status: "interrupted",
        failure: null,
      });
      expect(trace.filter((frame) => frame.method === "session/new")).toHaveLength(1);
      expect(trace.filter((frame) => frame.method === "session/cancel")).toHaveLength(0);
      expect(
        trace
          .filter((frame) => frame.method === "session/prompt")
          .map((frame) => frame.params.sessionId),
      ).toEqual(["vibe-1", "vibe-1"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    ["rate-limited", "usage_limit", "-31001"],
    ["auth-expired", "authentication_error", "-32000"],
    ["refused", "provider_error", "refusal"],
  ] as const)("reports the resend’s own failure when it is %s", ([scenario, kind, code]) =>
    Effect.gen(function* () {
      const { first, trace } = yield* runScenario(scenario);
      expect(first.at(-1)).toMatchObject({
        type: "turn.terminal",
        status: "failed",
        failure: {
          class: kind,
          code,
          ...(kind === "usage_limit" ? { usageLimitScope: "model" } : {}),
        },
      });
      expect(
        first.findLast((event) => event.type === "provider_thread.updated")?.providerThread
          .nativeThreadRef?.nativeId,
      ).toBe("vibe-2");
      expect(
        trace
          .filter((frame) => frame.method === "session/prompt")
          .map((frame) => frame.params.sessionId),
      ).toEqual(["vibe-1", "vibe-2"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "Describe the screenshot.",
    "/workspace/src/file.ts:12 should match the screenshot.",
  ])(
    "opens one fresh session and resends the same turn and image on the selected model for %s",
    (request) =>
      Effect.gen(function* () {
        const { first, trace, initialThread } = yield* runScenario("recovered", request);
        expect(first.at(-1)).toMatchObject({
          type: "turn.terminal",
          status: "completed",
          providerThreadId: initialThread.id,
        });
        expect(
          first.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
              ? [event.turnItem.message]
              : [],
          ),
        ).toEqual([notice]);
        expect(trace.filter((frame) => frame.method === "session/new")).toHaveLength(2);
        expect(trace.filter((frame) => frame.method === "session/close")).toEqual([
          { method: "session/close", params: { sessionId: "vibe-1" } },
        ]);
        expect(
          trace
            .filter((frame) => frame.method === "session/set_config_option")
            .map((frame) => frame.params),
        ).toEqual([
          expect.objectContaining({ sessionId: "vibe-1", value: "glm-5-4" }),
          expect.objectContaining({ sessionId: "vibe-2", value: "glm-5-4" }),
        ]);
        const prompts = trace
          .filter((frame) => frame.method === "session/prompt")
          .map((frame) => frame.params);
        expect(prompts.map((prompt) => prompt.sessionId)).toEqual(["vibe-1", "vibe-2", "vibe-2"]);
        expect(prompts[1].prompt[0].text).toContain("Remember QUARTZ.");
        expect(prompts[1].prompt[0].text).toContain(request);
        expect(prompts[1].prompt[1]).toEqual({
          type: "image",
          mimeType: "image/png",
          data: "AQID",
        });
        expect(prompts[1].prompt[1]).toEqual(prompts[0].prompt[1]);
        expect(prompts[2].prompt[0].text).toContain("Tell me more.");
        expect(prompts[2].prompt[0].text).not.toContain("Remember QUARTZ.");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["cap-again", "setup-fails"] as const)(
    "reports the cap once when recovery %s",
    (scenario) =>
      Effect.gen(function* () {
        const { first, trace } = yield* runScenario(scenario);
        expect(first.at(-1)).toMatchObject({
          type: "turn.terminal",
          status: "failed",
          failure: {
            code: "3051",
            summary: attemptedRecoverySummary,
            message: imageLimit.message,
            retryable: false,
          },
        });
        expect(trace.filter((frame) => frame.method === "session/new")).toHaveLength(2);
        expect(trace.filter((frame) => frame.method === "session/prompt")).toHaveLength(
          scenario === "cap-again" ? 2 : 1,
        );
        expect(
          first.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
          ),
        ).toBe(false);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves other ACP agents alone even if they emit the same error", () =>
    Effect.gen(function* () {
      const { first, trace } = yield* runScenario("another-agent");
      expect(first.at(-1)).toMatchObject({ type: "turn.terminal", status: "failed" });
      expect(trace.filter((frame) => frame.method === "session/new")).toHaveLength(1);
      expect(trace.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports the image limit when a slash command skips recovery", () =>
    Effect.gen(function* () {
      const { first, trace } = yield* runScenario("slash-command");
      expect(first.at(-1)).toMatchObject({
        type: "turn.terminal",
        status: "failed",
        failure: { code: "3051", summary: failureSummary },
      });
      expect(trace.filter((frame) => frame.method === "session/new")).toHaveLength(1);
      expect(trace.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    }).pipe(Effect.provide(layerTest)),
  );
});
