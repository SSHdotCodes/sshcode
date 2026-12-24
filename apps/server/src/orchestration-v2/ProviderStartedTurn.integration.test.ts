import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  isTerminalRunStatus,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { makeTestAdapter, type CapturedTurn } from "./testkit/ProviderSwitch.testkit.ts";

const selection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "fixture-model" };
const chat = ThreadId.make("provider-started-chat");
const fork = ThreadId.make("provider-started-fork");

it.live("a merged fork reaches the next prompt after a turn the provider started itself", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("provider-started-turn");
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const adapter = makeTestAdapter({
      driver: ProviderDriverKind.make("claudeAgent"),
      instanceId: selection.instanceId,
      capabilities: {
        ...ClaudeProviderCapabilitiesV2,
        threads: { ...ClaudeProviderCapabilitiesV2.threads, canForkThread: false },
      },
      modelSelection: selection,
      capturedTurns: captured,
      responseByRunOrdinal: {},
    });
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "provider-started-turn", runtimePolicyOverride: { cwd } },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
          Layer.provide(NodeServices.layer),
        ),
        runEffectWorker: true,
      },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const say = (threadId: ThreadId, id: string, message: object = {}) =>
        Effect.gen(function* () {
          const sent = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(id),
            text: id,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
            ...message,
          });
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId,
              afterSequence: sent.sequence,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" && isTerminalRunStatus(event.payload.status),
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId: chat,
        title: "Chat",
        projectId: ProjectId.make("provider-started-project"),
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        branch: null,
        worktreePath: cwd,
      });
      yield* say(chat, "first");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("fork"),
        sourceThreadId: chat,
        targetThreadId: fork,
        sourcePoint: { type: "latest_stable" },
        title: "Fork",
        createdAt: yield* DateTime.now,
      });
      yield* say(fork, "forked finding");
      yield* orchestrator.dispatch({
        type: "thread.merge_back",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("merge-back"),
        sourceThreadId: fork,
        targetThreadId: chat,
        sourcePoint: { type: "latest_stable" },
        createdAt: yield* DateTime.now,
      });
      // A background command ended: the provider began this turn and reads no prompt.
      yield* say(chat, "command finished", {
        createdBy: "agent",
        creationSource: "provider",
        dispatchMode: { type: "queue_after_active" },
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "Command finished",
        },
      });
      yield* say(chat, "use the fork");
      yield* say(chat, "and again");
      const texts = (yield* Ref.get(captured))
        .filter((turn) => turn.threadId === chat)
        .map((turn) => turn.text);
      assert.deepEqual([texts[0], texts[1], texts[3]], ["first", "command finished", "and again"]);
      assert.include(texts[2], "forked finding");
      assert.include(texts[2], "use the fork");
    }).pipe(Effect.provide(runtime));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
