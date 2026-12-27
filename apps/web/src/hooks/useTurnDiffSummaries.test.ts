import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
} from "@t3tools/contracts";
import { replaceVisibleTurnItem } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../test-fixtures";
import { createTurnDiffSummaries } from "./useTurnDiffSummaries";

it("keeps checkpoint associations while text streams and refreshes the target when a reply changes", () => {
  const { visibleTurnItems, threadId, runId, time } = makeStreamingTimelineFixture("First");
  const summary = createTurnDiffSummaries();
  let reads = 0;
  const input = {
    ...makeThreadProjectionFixture(),
    visibleTurnItems,
    checkpoints: [
      {
        id: CheckpointId.make("checkpoint"),
        scopeId: CheckpointScopeId.make("scope"),
        threadId,
        runId,
        nodeId: NodeId.make("root"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("refs/checkpoints/1"),
        status: "ready" as const,
        files: [],
        get capturedAt() {
          reads++;
          return DateTime.makeUnsafe(time(8));
        },
      },
    ],
  };
  const index = visibleTurnItems.length - 1;
  const last = visibleTurnItems[index]!;
  if (last.item.type !== "assistant_message") throw new Error("Expected answer");
  const initial = summary(input);
  expect(initial[0]?.assistantMessageId).toBe(last.item.messageId);
  reads = 0;
  const streamed = replaceVisibleTurnItem(visibleTurnItems, index, {
    ...last,
    item: { ...last.item, text: "More" },
  });
  expect(summary({ ...input, visibleTurnItems: streamed })).toBe(initial);
  expect(reads).toBe(0);
  const replaced = replaceVisibleTurnItem(streamed, index, {
    ...last,
    item: { ...last.item, messageId: MessageId.make("another") },
  });
  expect(summary({ ...input, visibleTurnItems: replaced })[0]?.assistantMessageId).toBe("another");
  expect(summary(input)[0]?.assistantMessageId).toBe(last.item.messageId);
  expect(summary(null)).toEqual([]);
});
