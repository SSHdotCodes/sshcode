import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, type ProviderReplayEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { AcpRegistryOrchestratorReplayHarness } from "../Adapters/AcpRegistryAdapterV2.testkit.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import {
  ACP_REGISTRY_MODEL_SELECTION,
  MULTI_TURN_FIRST_PROMPT,
  MULTI_TURN_SECOND_PROMPT,
  materializeFixtureInput,
  projectionFor,
} from "./fixtures/shared.ts";
import { runOrchestratorV2ProviderReplayScenario } from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";

const SCENARIO = "multi_turn";
const SESSION_ID = "grok-replay-session-1";

/**
 * The recorded two-turn ACP chat, cut by a server restart between its turns. The
 * second server resumes the native session with session/load, and the replay runner
 * pins its prompt to the bare request: the instruction record persisted by the first
 * server (adapter -> ProviderSessionManager -> RunExecutionService -> projection
 * store) must tell it the session already holds every block.
 */
const readTranscripts = Effect.fn("readTranscripts")(function* () {
  const recorded = yield* readProviderReplayTranscript(
    new URL(`./fixtures/${SCENARIO}/registry_transcript.ndjson`, import.meta.url),
  );
  const at = (label: string) =>
    recorded.entries.findIndex((entry) => "label" in entry && entry.label === label);
  const firstCompleted = at("first.completed");
  const initialize = recorded.entries.slice(at("initialize"), at("initialized") + 1);
  const created = recorded.entries[at("session.created")];
  const createdFrame = created?.type === "emit_inbound" ? created.frame : undefined;
  const models =
    typeof createdFrame === "object" && createdFrame !== null
      ? Reflect.get(Reflect.get(createdFrame, "result") as object, "models")
      : undefined;
  const resumed: ReadonlyArray<ProviderReplayEntry> = [
    ...initialize,
    {
      type: "expect_outbound",
      label: "session.load",
      frame: {
        kind: "request",
        method: "session/load",
        params: { sessionId: SESSION_ID, cwd: "<workspace>", mcpServers: "<any>" },
      },
    },
    {
      type: "emit_inbound",
      label: "session.loaded",
      frame: { kind: "response", method: "session/load", result: { models } },
    },
    ...recorded.entries.slice(at("second.prompt"), at("second.completed") + 1),
  ];
  const decode = (entries: ReadonlyArray<ProviderReplayEntry>) =>
    AcpRegistryOrchestratorReplayHarness.decodeTranscript({ ...recorded, entries });
  return {
    before: yield* decode(recorded.entries.slice(0, firstCompleted + 1)),
    after: yield* decode(resumed),
  };
});

describe("ACP instructions across a server restart", () => {
  it.effect("resumes the native session without resending the instruction block", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const transcripts = yield* readTranscripts();
        const workspace = yield* checkpointWorkspace(SCENARIO);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* Effect.acquireRelease(
          fs.makeTempDirectory({ prefix: "t3-orchestration-v2-acp-instruction-restart-" }),
          (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie),
        );
        const materialized = yield* materializeFixtureInput({
          scenario: SCENARIO,
          fixtureInput: {
            steps: [
              { type: "message", text: MULTI_TURN_FIRST_PROMPT },
              { type: "message", text: MULTI_TURN_SECOND_PROMPT },
            ],
          },
          driver: ProviderDriverKind.make("acpRegistry"),
          modelSelection: ACP_REGISTRY_MODEL_SELECTION,
        });
        const firstIdle = materialized.steps.findIndex((step) => step.type === "await_thread_idle");
        const layerDatabase = SqlitePersistence.layerFromPath(
          path.join(tempDir, "state.sqlite"),
        ).pipe(Layer.provide(NodeServices.layer));
        const scenario = (
          name: string,
          transcript: typeof transcripts.before,
          steps: typeof materialized.steps,
        ) => ({
          name: `${SCENARIO}:${name}`,
          transcript,
          commands: steps.flatMap((step) => (step.type === "dispatch" ? [step.command] : [])),
          steps,
          projectionThreadIds: materialized.projectionThreadIds,
          runtimePolicyOverride: { cwd: workspace },
        });

        const before = yield* Effect.scoped(
          runOrchestratorV2ProviderReplayScenario(
            scenario(
              "before-restart",
              transcripts.before,
              materialized.steps.slice(0, firstIdle + 1),
            ),
            AcpRegistryOrchestratorReplayHarness,
            { databaseLayer: layerDatabase },
          ),
        );
        const stored = projectionFor(before, SCENARIO).providerThreads[0];
        assert.equal(stored?.nativeMetadata?.acpInstructions?.sessionId, SESSION_ID);
        assert.isDefined(stored?.nativeMetadata?.acpInstructions?.blocks);

        // A new server on the same database. The replay rejects any prompt that differs
        // from the bare second request.
        const after = yield* Effect.scoped(
          runOrchestratorV2ProviderReplayScenario(
            scenario("after-restart", transcripts.after, materialized.steps.slice(firstIdle + 1)),
            AcpRegistryOrchestratorReplayHarness,
            { databaseLayer: layerDatabase },
          ),
        );
        assert.deepEqual(
          projectionFor(after, SCENARIO).runs.map((run) => run.status),
          ["completed", "completed"],
        );
      }).pipe(
        provideDeterministicTestRuntime,
        Effect.provide(Layer.merge(IdAllocator.layer, NodeServices.layer)),
      ),
    ),
  );
});
