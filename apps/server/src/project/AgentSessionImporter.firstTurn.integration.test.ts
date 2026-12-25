import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeTestAdapter,
  type CapturedTurn,
} from "../orchestration-v2/testkit/ProviderSwitch.testkit.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";

const nativeId = "967ad2ec-0667-457b-8794-453286c35fdb";
const at = "2026-01-01T00:00:00.000Z";

it.live.each([
  ["claudeAgent", "resumes it"],
  ["codex", "resumes it"],
  ["claudeAgent", "cannot resume it"],
  // A terminal still holds the session, so the chat goes on in a full copy of it.
  ["codex", "copies it"],
] as const)(
  "the first message in an imported %s chat goes to its own session (the agent %s)",
  ([source, outcome]) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace(`imported-first-turn-${source}`);
      const driver = ProviderDriverKind.make(source);
      const instanceId = ProviderInstanceId.make(source);
      const projectId = ProjectId.make("imported-first-turn");
      const threadId = ThreadId.make(`import:${source}:${nativeId}`);
      const modelSelection = { instanceId, model: "fixture-model" };
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const starts = yield* Ref.make<ReadonlyArray<string>>([]);
      const adapter = makeTestAdapter({
        driver,
        instanceId,
        capabilities: CodexProviderCapabilitiesV2,
        modelSelection,
        capturedTurns,
        responseByRunOrdinal: { 1: "Done." },
        runtimeStarts: starts,
        failResume: outcome === "cannot resume it",
        ...(outcome === "copies it"
          ? { resumeAs: "own-copy", interruptedRunOrdinals: new Set([1]) }
          : {}),
      });
      const registry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        get: () => Effect.succeed(adapter),
        list: () => Effect.succeed([instanceId]),
        getMetadata: () =>
          Effect.succeed({
            driver,
            continuationKey: "fixture-home",
            enabled: true,
            capabilities: CodexProviderCapabilitiesV2,
          }),
      });
      const importer = AgentSessionImporter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            ThreadCommandExecutor.layer,
            registry,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeed(Option.some({ id: projectId, workspaceRoot: workspace } as never)),
            }),
            Layer.mock(ProviderSessionRuntime.ProviderSessionRuntimeRepository)({
              list: () => Effect.succeed([]),
              upsert: () => Effect.void,
              recordImportedTranscript: () => Effect.void,
            }),
            Layer.mock(AgentSessionScanner.AgentSessionScanner)({
              recentThreads: () =>
                Stream.succeed({
                  _tag: "Importable",
                  source: {
                    provider: source,
                    providerInstanceId: instanceId,
                    providerSessionId: nativeId,
                    filePath: "/fixture/session.jsonl",
                    size: 1,
                    mtimeMs: 1,
                    device: 1,
                    inode: 1,
                    birthtimeMs: 1,
                  },
                  thread: {
                    source,
                    providerInstanceId: instanceId,
                    providerSessionId: nativeId,
                    title: "From the terminal",
                    model: "fixture-model",
                    createdAt: at,
                    updatedAt: at,
                    messages: [
                      { role: "user", text: "Fix the login page.", createdAt: at },
                      { role: "assistant", text: "Fixed in login.ts.", createdAt: at },
                    ],
                  },
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const { importRecentAgentThreads } = yield* AgentSessionImporter.AgentSessionImporter;
        assert.equal((yield* importRecentAgentThreads({ projectId })).importedCount, 1);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const send = (id: string, text: string) =>
          Effect.gen(function* () {
            const ended = yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.userMessageId === id &&
                  ["waiting", "completed", "interrupted"].includes(event.payload.status),
              ),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(id),
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(ended);
            yield* worker.drain();
          });
        yield* send("first", "And the logout page?");
        const [turn] = yield* Ref.get(capturedTurns);
        assert.include(turn!.text, "And the logout page?");
        assert.equal(turn!.text.includes("Fixed in login.ts."), outcome === "cannot resume it");
        assert.deepEqual(yield* Ref.get(starts), [nativeId]);
        if (outcome !== "copies it") return;
        // The first answer was stopped. The copy knows the history all the same.
        yield* send("second", "Only the logout page.");
        const second = (yield* Ref.get(capturedTurns))[1]!;
        assert.include(second.text, "Only the logout page.");
        assert.notInclude(second.text, "Fixed in login.ts.");
      }).pipe(
        Effect.provide(
          importer.pipe(
            Layer.provideMerge(
              ProviderReplayHarness.layerWithRegistry(
                { name: `imported-first-turn-${source}` },
                registry,
                { runEffectWorker: false },
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);
