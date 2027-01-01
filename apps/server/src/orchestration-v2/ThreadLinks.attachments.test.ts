import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { attachedLinkTargets } from "./ThreadLinks.ts";

const run = RunId.make("run:live");
const here = EnvironmentId.make("environment:here");
const target = ThreadId.make("thread:attached");
const at = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");

const record = {
  version: 1 as const,
  kind: "thread" as const,
  contextId: ComposerContextId.make("thread_x"),
  label: "Notes",
  environmentId: here,
  threadId: target,
  title: "Notes",
};

const message = (
  changes: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make("message:owner"),
  threadId: ThreadId.make("thread:linked"),
  runId: run,
  nodeId: null,
  role: "user",
  createdBy: "user",
  creationSource: "web",
  text: "Report it to [Notes](t3-context://v1/thread/thread_x)",
  context: { version: 1, records: [record] },
  attachments: [],
  streaming: false,
  createdAt: at,
  updatedAt: at,
  ...changes,
});

describe("attachedLinkTargets", () => {
  it("finds the chats of every message the owner wrote in the run", () => {
    const other = { ...record, threadId: ThreadId.make("thread:second") };
    expect(
      attachedLinkTargets(
        [
          message(),
          message({ id: MessageId.make("message:plain"), text: "Thanks", context: undefined }),
          message({
            id: MessageId.make("message:steer"),
            creationSource: "mobile",
            context: { version: 1, records: [other] },
          }),
        ],
        run,
      ),
    ).toEqual([
      {
        messageId: MessageId.make("message:owner"),
        environmentId: here,
        threadId: target,
        peerWroteSince: false,
      },
      {
        messageId: MessageId.make("message:steer"),
        environmentId: here,
        threadId: other.threadId,
        peerWroteSince: false,
      },
    ]);
  });

  it("deduplicates repeated references to the same attached chat within one owner message", () => {
    const secondChip = {
      ...record,
      contextId: ComposerContextId.make("thread_y"),
    };
    expect(
      attachedLinkTargets(
        [
          message({
            text: "Report to [Notes](t3-context://v1/thread/thread_x) and [Notes](t3-context://v1/thread/thread_y)",
            context: { version: 1, records: [record, secondChip] },
          }),
        ],
        run,
      ),
    ).toEqual([
      {
        messageId: MessageId.make("message:owner"),
        environmentId: here,
        threadId: target,
        peerWroteSince: false,
      },
    ]);
  });

  it("tells which chats were attached before a linked peer wrote in the same run", () => {
    const peer = (at: string, runId = run) =>
      message({
        id: MessageId.make(`message:peer:${at}`),
        runId,
        createdBy: "agent",
        creationSource: "mcp",
        context: undefined,
        linkedPeer: {
          linkId: CommandId.make("link:1"),
          title: "Peer",
          providerInstanceId: ProviderInstanceId.make("codex"),
          remote: true,
        },
        createdAt: DateTime.makeUnsafe(at),
      });
    const since = (...messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
      attachedLinkTargets([message(), ...messages], run).map((chat) => chat.peerWroteSince);
    expect(since(peer("2026-12-23T23:59:59.000Z"))).toEqual([false]);
    expect(since(peer("2026-12-24T00:00:01.000Z", RunId.make("run:next")))).toEqual([false]);
    // The same millisecond counts as since.
    expect(since(peer("2026-12-24T00:00:00.000Z"))).toEqual([true]);
    expect(
      since(
        peer("2026-12-24T00:00:01.000Z"),
        message({
          id: MessageId.make("message:again"),
          createdAt: DateTime.makeUnsafe("2026-12-24T00:00:02.000Z"),
        }),
      ),
    ).toEqual([true, false]);
  });

  it.each<readonly [string, Partial<OrchestrationV2ConversationMessage>]>([
    ["another run", { runId: RunId.make("run:earlier") }],
    ["no run yet", { runId: null }],
    ["an id only in the text", { context: undefined, text: `Send it to ${target}` }],
    ["a chip without its record", { context: { version: 1, records: [] } }],
    ["a chip the owner removed", { text: "Report it" }],
    [
      "another kind of record",
      { context: { version: 1, records: [{ ...record, kind: "skill", name: target } as never] } },
    ],
    ["an agent", { createdBy: "agent" }],
    ["the system", { createdBy: "system" }],
    ["the assistant", { role: "assistant" }],
    ["a recovery", { creationSource: "server" }],
    ["a workflow", { creationSource: "workflows" }],
    ["a tool", { creationSource: "mcp" }],
    ["a provider", { creationSource: "provider" }],
    ["a message with a reserved sender prefix", { id: MessageId.make("guest-message-1") }],
    ["a schedule or webhook", { scheduledTaskId: ScheduledTaskId.make("task:1") }],
    [
      "a linked peer",
      {
        linkedPeer: {
          linkId: CommandId.make("link:1"),
          title: "Peer",
          providerInstanceId: ProviderInstanceId.make("codex"),
          remote: true,
        },
      },
    ],
    ["another chat", { senderThreadId: ThreadId.make("thread:other") }],
    ["a remote lead", { remoteSenderThreadId: ThreadId.make("thread:lead") }],
    ["a chat on the other computer", { senderLabel: "“Other” on Mac" }],
    ["a chat that moved away", { awaySender: { threadId: ThreadId.make("thread:away") } }],
    [
      "a notice",
      {
        notification: {
          source: { kind: "background_task" },
          outcome: "completed",
          summary: "Done",
        },
      },
    ],
    [
      "a subagent wake",
      {
        delegatedCompletion: {
          parentRunId: run,
          generation: 1,
          taskIds: [NodeId.make("task:1")],
        },
      },
    ],
  ])("ignores a chat attached by or in %s", (_name, changes) => {
    expect(attachedLinkTargets([message(changes)], run)).toEqual([]);
  });
});
