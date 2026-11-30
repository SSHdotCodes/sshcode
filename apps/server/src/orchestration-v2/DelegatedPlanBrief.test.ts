import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ExecutionResources from "../execution/ExecutionResources.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const fakeAdapter = (driver: string, ignoresInteractionMode: boolean) =>
  ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    ...(ignoresInteractionMode ? { ignoresInteractionMode: true as const } : {}),
    openSession: () => Effect.die("Runs here never reach a provider"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" };
const pi = { instanceId: ProviderInstanceId.make("pi"), model: "anthropic/claude-sonnet" };
const layerDatabase = SqlitePersistence.layerMemory;
// No effect worker: runs stay unstarted and never reach a provider.
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "delegated-plan-brief" },
        ProviderAdapterRegistry.layerFromAdapters([
          fakeAdapter("codex", false),
          fakeAdapter("pi", true),
        ]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ExecutionResources.layer),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const PLAN_TEXT = "## SSHCode interaction mode: Plan";
const TASK = "Find why the build is slow";

/** A lead in `mode` on Codex delegates one task to `target`; returns the brief the child got. */
const delegatedBrief = (
  suffix: string,
  mode: "plan" | "default",
  target: typeof codex | typeof pi,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make(`thread:lead-${suffix}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${suffix}`),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:delegated-plan-brief"),
      title: "Lead",
      modelSelection: codex,
      runtimeMode: "full-access",
      interactionMode: mode,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${suffix}`),
      threadId: parentThreadId,
      messageId: MessageId.make(`message:${suffix}`),
      text: "Plan the fix",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${suffix}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: TASK,
      modelSelection: target,
      runtimeMode: "full-access",
      interactionMode: mode,
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const child = yield* orchestrator.getThreadProjection(parent.subagents[0]!.childThreadId!);
    assert.equal(child.thread.interactionMode, mode);
    assert.equal(parent.subagents[0]!.prompt, TASK);
    return child.messages.filter((message) => message.role === "user").map((m) => m.text);
  });

it.effect(
  "a Plan lead's brief to a harness that ignores the mode opens with the plan text once",
  () =>
    Effect.gen(function* () {
      const [brief, ...rest] = yield* delegatedBrief("plan-pi", "plan", pi);
      assert.isEmpty(rest);
      assert.isTrue(brief!.startsWith(PLAN_TEXT));
      assert.isTrue(brief!.endsWith(`\n\n${TASK}`));
      assert.equal(brief!.split(PLAN_TEXT).length, 2);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a Plan lead's brief to a Plan-capable harness is sent as written", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* delegatedBrief("plan-codex", "plan", codex), [TASK]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a Default lead's brief to a harness that ignores the mode is sent as written", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* delegatedBrief("default-pi", "default", pi), [TASK]);
  }).pipe(Effect.provide(layerTest)),
);
