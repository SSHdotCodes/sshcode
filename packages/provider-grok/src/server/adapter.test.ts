// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { GrokSettings } from "../settings.ts";
import { makeGrokAdapterV2, registerGrokAskUserQuestionExtensions } from "./adapter.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const DEFAULT_GROK_SETTINGS = Schema.decodeSync(GrokSettings)({});
const instanceId = ProviderInstanceId.make("grok");
const select = (model: string, reasoningEffort?: string): ModelSelection => ({
  instanceId,
  model,
  ...(reasoningEffort === undefined
    ? {}
    : { options: [{ id: "reasoningEffort", value: reasoningEffort }] }),
});

const ModelRequest = Schema.Struct({
  method: Schema.String,
  params: Schema.Struct({
    modelId: Schema.optional(Schema.String),
    configId: Schema.optional(Schema.String),
    value: Schema.optional(Schema.String),
    _meta: Schema.optional(Schema.Struct({ reasoningEffort: Schema.optional(Schema.String) })),
  }),
});
const decodeModelRequest = Schema.decodeUnknownSync(Schema.fromJsonString(ModelRequest));

/** The model and effort writes Grok received, in wire order. */
function modelWrites(requestLogPath: string): ReadonlyArray<string> {
  return NodeFS.readFileSync(requestLogPath, "utf8")
    .split("\n")
    .filter(
      (line) =>
        line.includes('"session/set_model"') || line.includes('"session/set_config_option"'),
    )
    .map((line) => {
      const { method, params } = decodeModelRequest(line);
      return method === "session/set_model"
        ? `set_model ${params.modelId}${params._meta?.reasoningEffort ? ` effort=${params._meta.reasoningEffort}` : ""}`
        : `set_config_option ${params.configId}=${params.value}`;
    });
}

/**
 * Opens a Grok session on the first selection, then runs one turn per later
 * selection on the same live session. Returns the model and effort writes each
 * step sent.
 */
const writesPerSelection = (
  selections: ReadonlyArray<ModelSelection>,
  agentEnvironment: Readonly<Record<string, string>>,
  notices: string[] = [],
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-grok-effort-" });
    const requestLogPath = path.join(directory, "requests.ndjson");
    yield* fileSystem.writeFileString(requestLogPath, "");
    const agentPath = yield* path.fromFileUrl(
      new URL("./testFixtures/grok-model-selection-agent.mjs", import.meta.url),
    );
    const adapter = yield* makeGrokAdapterV2({
      instanceId,
      settings: DEFAULT_GROK_SETTINGS,
      environment: {},
      hostPlatform: yield* HostProcess.Platform,
      selfInvocation: yield* resolveSelfInvocation(),
      makeRuntime: (runtimeInput) =>
        Effect.gen(function* () {
          const context = yield* Layer.build(
            AcpSessionRuntime.layer({
              ...runtimeInput,
              spawn: {
                command: process.execPath,
                args: [agentPath],
                cwd: runtimeInput.cwd,
                env: { ...agentEnvironment, T3_ACP_REQUEST_LOG_PATH: requestLogPath },
              },
              authMethodId: "cached_token",
            }),
          );
          return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
            Effect.provide(context),
          );
        }),
    });
    const threadId = ThreadId.make("grok-effort-thread");
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: directory,
    });
    const [first, ...rest] = selections;
    if (first === undefined) return [];
    const writes: Array<ReadonlyArray<string>> = [];
    const step = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const before = modelWrites(requestLogPath).length;
        const result = yield* effect;
        writes.push(modelWrites(requestLogPath).slice(before));
        return result;
      });
    const runtime = yield* step(
      adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-effort-session"),
        modelSelection: first,
        runtimePolicy,
      }),
    );
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: first,
      runtimePolicy,
    });
    const now = yield* DateTime.now;
    for (const [index, modelSelection] of rest.entries()) {
      const ordinal = index + 1;
      const suffix = `${threadId}:${ordinal}`;
      yield* step(
        runtime.startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("grok-effort-project"),
            title: "Grok effort",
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
          threadId,
          runId: RunId.make(`run:${suffix}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt:${suffix}`),
          rootNodeId: NodeId.make(`node:${suffix}`),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`message:${suffix}`),
            text: "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        }),
      );
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice")
              notices.push(event.turnItem.message);
          }),
        ),
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
    }
    return writes;
  }).pipe(Effect.scoped, Effect.provide(layerTest));

describe("Grok reasoning effort", () => {
  // Grok's session starts at xhigh on grok-4.6. grok-4.6-fast offers only
  // high and low, and resets to high when a switch carries no effort.
  const selections = [
    select("grok-4.6", "low"),
    select("grok-4.6", "high"),
    select("grok-4.6"),
    select("grok-4.6", "high"),
    select("grok-4.6-fast", "xhigh"),
    select("grok-4.6", "low"),
  ];

  it.live("starts the native Grok release missing from the manifest", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* writesPerSelection([select("grok-88.9", "high")], {
          T3_GROK_MOCK_PROTOCOL: "1",
          T3_GROK_MOCK_NEW: "1",
        }),
        [["set_model grok-88.9 effort=high"]],
      );
    }),
  );

  it.live("protocol 1 carries the selected effort on session/set_model", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* writesPerSelection(selections, { T3_GROK_MOCK_PROTOCOL: "1" }), [
        ["set_model grok-4.6 effort=low"],
        ["set_model grok-4.6 effort=high"],
        [],
        ["set_model grok-4.6 effort=high"],
        ["set_model grok-4.6-fast effort=high"],
        ["set_model grok-4.6 effort=low"],
      ]);
    }),
  );

  it.live("newer protocols write the session's own reasoning_effort option", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* writesPerSelection(selections, { T3_GROK_MOCK_PROTOCOL: "2" }), [
        ["set_config_option reasoning_effort=low"],
        ["set_config_option reasoning_effort=high"],
        [],
        [],
        ["set_config_option model=grok-4.6-fast"],
        ["set_config_option model=grok-4.6", "set_config_option reasoning_effort=low"],
      ]);
    }),
  );

  it.live.each(["1", "2"])(
    "reports one mismatch across repeated turns on protocol %s",
    (protocol) =>
      Effect.gen(function* () {
        const notices: string[] = [];
        yield* writesPerSelection(
          [
            select("grok-4.6", "low"),
            select("grok-4.6", "low"),
            select("grok-4.6-fast", "xhigh"),
            select("grok-4.6-fast", "xhigh"),
          ],
          { T3_GROK_MOCK_PROTOCOL: protocol },
          notices,
        );
        assert.lengthOf(notices, 1);
        assert.include(notices[0]!, "xhigh");
        assert.include(notices[0]!, "Using high");
      }),
  );

  it.live("an effort Grok refuses keeps the model switch and opens the session", () =>
    Effect.gen(function* () {
      const refused = [select("grok-4.6-fast", "low")];
      assert.deepEqual(
        yield* writesPerSelection(refused, {
          T3_GROK_MOCK_PROTOCOL: "1",
          T3_GROK_MOCK_REJECT_EFFORT: "low",
        }),
        [["set_model grok-4.6-fast effort=low", "set_model grok-4.6-fast effort=high"]],
      );
      assert.deepEqual(
        yield* writesPerSelection(refused, {
          T3_GROK_MOCK_PROTOCOL: "2",
          T3_GROK_MOCK_REJECT_EFFORT: "low",
        }),
        [["set_config_option model=grok-4.6-fast", "set_config_option reasoning_effort=low"]],
      );
    }),
  );
});

describe("Grok Fast mode", () => {
  // Fast mode runs the model's fast variant; switching it off returns to the model itself.
  const fast = (model: string, on: boolean, reasoningEffort?: string): ModelSelection => ({
    instanceId,
    model,
    options: [
      { id: "fastMode", value: on },
      ...(reasoningEffort === undefined ? [] : [{ id: "reasoningEffort", value: reasoningEffort }]),
    ],
  });
  const selections = [
    fast("grok-4.6", false, "low"),
    fast("grok-4.6", true, "high"),
    fast("grok-4.6", false, "low"),
    // An older chat that picked the fast model by name keeps running it.
    select("grok-4.6-fast", "high"),
  ];

  it.live("protocol 1 switches between the model and its fast variant", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* writesPerSelection(selections, { T3_GROK_MOCK_PROTOCOL: "1" }), [
        ["set_model grok-4.6 effort=low"],
        ["set_model grok-4.6-fast effort=high"],
        ["set_model grok-4.6 effort=low"],
        ["set_model grok-4.6-fast effort=high"],
      ]);
    }),
  );

  it.live("newer protocols switch the model option to the fast variant", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* writesPerSelection(selections, { T3_GROK_MOCK_PROTOCOL: "2" }), [
        ["set_config_option reasoning_effort=low"],
        ["set_config_option model=grok-4.6-fast"],
        ["set_config_option model=grok-4.6", "set_config_option reasoning_effort=low"],
        ["set_config_option model=grok-4.6-fast"],
      ]);
    }),
  );
});

it.effect("shows a Grok question that takes several answers as one, and returns them all", () =>
  Effect.gen(function* () {
    type Register = Parameters<typeof registerGrokAskUserQuestionExtensions>[0];
    const handlers = new Map<
      string,
      (params: unknown, context: unknown) => Effect.Effect<unknown>
    >();
    const shown: Array<Parameters<Register["requestUserInput"]>[0]> = [];
    yield* registerGrokAskUserQuestionExtensions({
      runtime: {
        handleExtRequest: (method: string, _schema: unknown, handler: never) =>
          Effect.sync(() => void handlers.set(method, handler)),
      } as unknown as Register["runtime"],
      requestUserInput: (request) => {
        shown.push(request);
        return Effect.succeed({
          acknowledgeNativeResponse: Effect.void,
          answers: { checks: ["Tests", "Docs"] },
        });
      },
    });
    const response = yield* handlers.get("x.ai/ask_user_question")!(
      {
        sessionId: "session-1",
        toolCallId: "tool-1",
        mode: "default",
        questions: [
          {
            id: "checks",
            question: "Which checks?",
            multiSelect: true,
            options: [{ label: "Tests" }, { label: "Docs" }, { label: "Types" }],
          },
        ],
      },
      {},
    );
    assert.isTrue(shown[0]?.questions[0]?.multiSelect);
    assert.deepEqual(response, {
      outcome: "accepted",
      answers: { "Which checks?": ["Tests", "Docs"] },
    });
  }),
);
