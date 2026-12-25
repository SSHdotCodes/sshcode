import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";

export function assertPiLateExtensionOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  const notices = projection.turnItems.filter(
    (item) =>
      item.type === "system_notice" || (item.type === "dynamic_tool" && item.toolName === "notify"),
  );
  assert.lengthOf(notices, 3);
  const [startup, first, second] = notices;
  // What an extension reports while Pi starts waits for the first turn.
  assert.equal(startup?.runId, projection.runs[0]?.id);
  assert.isTrue(startup?.type === "dynamic_tool");
  if (startup?.type === "dynamic_tool")
    assert.include(startup.input as object, { notifyType: "warning" });
  assert.equal(first?.runId, projection.runs[0]?.id);
  assert.isTrue(first?.type === "dynamic_tool");
  if (first?.type === "dynamic_tool")
    assert.deepStrictEqual(first.input, {
      message: "Late notice",
      notifyType: "warning",
    });
  assert.equal(second?.runId, projection.runs[1]?.id);
  assert.isTrue(second?.type === "system_notice" && second.message === "Late summary");
}
