// @effect-diagnostics nodeBuiltinImport:off - puts V8 in the state of a long-running server.
import * as NodeV8 from "node:v8";
import { NodeId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

// What V8 does by itself after compiling about 1 MB of patterns, see base64BodyEnd.
NodeV8.setFlagsFromString("--no-regexp-optimization");
const { stripUnservedToolOutputImageBytes } = await import("./toolOutputImageBytes.ts");

it("keeps a large image an agent read out of the stored item after days of uptime", () => {
  const now = DateTime.makeUnsafe("2026-10-06T00:00:00.000Z");
  const data = "A".repeat(8_000_000);
  const item = {
    id: TurnItemId.make("turn-item:tool"),
    threadId: ThreadId.make("thread:tool"),
    runId: null,
    nodeId: NodeId.make("node:tool"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName: "Read",
    input: {},
    output: { file: { type: "image/png", base64: data } },
  } as unknown as OrchestrationV2TurnItem;
  expect(stripUnservedToolOutputImageBytes(item)).toMatchObject({
    output: { file: { type: "image/png", sizeBytes: 6_000_000 } },
  });
});
