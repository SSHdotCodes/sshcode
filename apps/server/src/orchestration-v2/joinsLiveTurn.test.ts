import { assert, it } from "@effect/vitest";
import { MessageId, NodeId, RunId } from "@t3tools/contracts";
import { joinsLiveTurn } from "./NotificationMailbox.ts";

type Message = Parameters<typeof joinsLiveTurn>[0];
type Kind = "monitor" | "background_task" | "system" | "delegated_task";

const waited = NodeId.make("waited");
const free = NodeId.make("free");

const news = (id: string, kind: Kind, extra: Partial<Message> = {}): Message => ({
  id: MessageId.make(id),
  createdBy: "agent",
  creationSource: "server",
  notification: {
    source: kind === "delegated_task" ? { kind, taskIds: [free] } : { kind },
    outcome: "completed",
    summary: "News",
  },
  ...extra,
});
const subagents = [
  { id: waited, completionWake: "settled_only" as const },
  { id: free, completionWake: "always" as const },
];
const result = (...taskIds: ReadonlyArray<NodeId>) =>
  news("message:delegated", "delegated_task", {
    notification: undefined,
    delegatedCompletion: { parentRunId: RunId.make("run"), generation: 1, taskIds },
  });

it("sends the server's news into the turn that is running", () => {
  for (const message of [
    news("message:monitor:1", "monitor"),
    news("message:question", "delegated_task"),
    news("message:thread-send-completion:run:lead", "background_task"),
    news("message:created-chat-failure:child", "system"),
    news("message:secret-request-answer:1", "system"),
    result(free),
  ])
    assert.isTrue(joinsLiveTurn(message, subagents), message.id);
});

it("leaves everything else to its own turn", () => {
  for (const message of [
    // A provider's own background wake is that provider's to place.
    news("message:provider-wake", "background_task"),
    news("message:restart", "system"),
    news("message:monitor:1", "monitor", { createdBy: "user" }),
    news("message:thread-send-completion:run:lead", "background_task", { creationSource: "mcp" }),
    // The turn waits for this one itself.
    result(free, waited),
  ])
    assert.isFalse(joinsLiveTurn(message, subagents), message.id);
});
