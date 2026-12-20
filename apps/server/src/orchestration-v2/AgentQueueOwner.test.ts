import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { ownsQueuedSend } from "./AgentQueueOwner.ts";
import { encodeRequestPart } from "./taskReference.ts";

const threadId = ThreadId.make("agent:%caller");
const peerEnvironmentId = EnvironmentId.make("receiver-2");
const local = { threadId };
const peer = { threadId, peerEnvironmentId };
const send = (operation: string) =>
  ({
    createdBy: "agent",
    creationSource: "mcp",
    id: MessageId.make(
      ["message", "mcp", "scope", operation, "id:1"].map(encodeRequestPart).join(":"),
    ),
  }) as const;

describe("queued send identity", () => {
  const here = { ...send("thread-send"), senderThreadId: threadId };
  const remote = send(`other-computer-send:${peerEnvironmentId}:${threadId}`);
  it("requires the recorded local sender and the exact send operation", () => {
    expect(ownsQueuedSend(local, here)).toBe(true);
    expect(ownsQueuedSend(local, send("thread-send"))).toBe(false);
    expect(ownsQueuedSend({ threadId: ThreadId.make("elsewhere") }, here)).toBe(false);
    expect(ownsQueuedSend(local, { ...here, ...send("thread-send-extra") })).toBe(false);
    expect(ownsQueuedSend(local, { ...here, id: MessageId.make(`${here.id}:extra`) })).toBe(false);
  });
  it("scopes historical peer sends to both the environment and the sending chat", () => {
    expect(ownsQueuedSend(peer, remote)).toBe(true);
    expect(
      ownsQueuedSend({ ...peer, peerEnvironmentId: EnvironmentId.make("elsewhere") }, remote),
    ).toBe(false);
    expect(ownsQueuedSend({ ...peer, threadId: ThreadId.make("agent:%caller-2") }, remote)).toBe(
      false,
    );
    expect(ownsQueuedSend(local, { ...remote, senderThreadId: threadId })).toBe(false);
    expect(ownsQueuedSend(peer, here)).toBe(false);
  });
  it("excludes owner, UI, and wake messages even with a matching id", () => {
    for (const [sender, msg] of [
      [local, here],
      [peer, remote],
    ] as const) {
      expect(ownsQueuedSend(sender, { ...msg, createdBy: "user" })).toBe(false);
      expect(ownsQueuedSend(sender, { ...msg, creationSource: "web" })).toBe(false);
      expect(
        ownsQueuedSend(sender, {
          ...msg,
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "update",
          },
        }),
      ).toBe(false);
    }
  });
});
