import { NodeId, RunId } from "@t3tools/contracts";
import { linkedSenderLabel } from "@t3tools/provider-core/server/linkedPeerText";
import { describe, expect, it } from "vite-plus/test";

import { requestLength } from "./NotificationMailbox.ts";

describe("requestLength", () => {
  const text = "please $review this";
  const typed = { createdBy: "user", creationSource: "web" } as const;
  const report = {
    createdBy: "agent",
    creationSource: "server",
    delegatedCompletion: {
      parentRunId: RunId.make("run"),
      generation: 1,
      taskIds: [NodeId.make("task")],
    },
  } as const;

  it.each([
    ["a message the user typed", typed, text.length],
    ["a brief another agent wrote", { createdBy: "agent", creationSource: "mcp" }, text.length],
    ["a subagent's result", report, 0],
    ["a linked chat", { ...typed, senderLabel: linkedSenderLabel("Docs", true) }, 0],
  ] as const)("counts what %s asks for", (_, message, expected) => {
    expect(requestLength(message, text)).toBe(expected);
  });
});
