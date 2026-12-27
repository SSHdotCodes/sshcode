import { describe, expect, it } from "vite-plus/test";
import { MessageId, NodeId, ProviderDriverKind, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { makeAssistantStreamingFilter, splitBufferedAssistantText } from "./assistantStreaming.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const message = (text: string, streaming = true): ProviderAdapter.ProviderAdapterV2Event => ({
  type: "message.updated",
  driver: ProviderDriverKind.make("codex"),
  message: {
    id: MessageId.make("message"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    createdBy: "agent",
    creationSource: "provider",
    updatedAt: DateTime.makeUnsafe("2026-09-14T00:00:00Z"),
    role: "assistant",
    text,
    attachments: [],
    createdAt: DateTime.makeUnsafe("2026-09-14T00:00:00Z"),
    streaming,
  },
});

const turnItem = (
  text: string,
  streaming = true,
  type: "assistant_message" | "reasoning" = "assistant_message",
): ProviderAdapter.ProviderAdapterV2Event => ({
  type: "turn_item.updated",
  driver: ProviderDriverKind.make("codex"),
  turnItem: {
    id: TurnItemId.make("item"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: streaming ? "running" : "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-14T00:00:00Z"),
    ...(type === "assistant_message" ? { type, messageId: MessageId.make("message") } : { type }),
    text,
    streaming,
  },
});

const toolItem = (id: string): ProviderAdapter.ProviderAdapterV2Event =>
  ({
    type: "turn_item.updated",
    driver: ProviderDriverKind.make("codex"),
    turnItem: { id: TurnItemId.make(id), type: "dynamic_tool", status: "running" },
  }) as unknown as ProviderAdapter.ProviderAdapterV2Event;

describe("V2 assistant streaming", () => {
  it("releases held text before the tool call that follows it", () => {
    // The text of a message that stays open across its tool calls used to be stored only
    // when the next message started, so it took its place after those tool calls.
    const filter = makeAssistantStreamingFilter("paragraph");
    const held = turnItem("Let me read the module.");
    expect(filter(held, 0)).toBeNull();
    expect(filter.releaseBefore(toolItem("tool-1"), 5)).toEqual([held]);
    // Released once: the tool's progress and the next tool have nothing more to release.
    expect(filter.releaseBefore(toolItem("tool-1"), 6)).toEqual([]);
    expect(filter.releaseBefore(toolItem("tool-2"), 7)).toEqual([]);
    const final = turnItem("Let me read the module.", false);
    expect(filter(final, 500)).toBe(final);
  });

  it("releases only the part of a message that was not delivered yet", () => {
    const filter = makeAssistantStreamingFilter("paragraph");
    expect(filter(turnItem("First\n\nSec"), 0)).toMatchObject({ turnItem: { text: "First\n\n" } });
    expect(filter.releaseBefore(toolItem("tool-1"), 5)).toMatchObject([
      { turnItem: { text: "First\n\nSec" } },
    ]);
    // Later text never steps back to the last paragraph boundary.
    expect(filter(turnItem("First\n\nSecond"), 500)).toBeNull();
    expect(filter(turnItem("First\n\nSecond\n\nThi"), 1000)).toMatchObject({
      turnItem: { text: "First\n\nSecond\n\n" },
    });
  });

  it("releases nothing for fully delivered text, other text items, or turn mode", () => {
    const filter = makeAssistantStreamingFilter("paragraph");
    expect(filter(turnItem("Done.\n\n"), 0)).toMatchObject({ turnItem: { text: "Done.\n\n" } });
    expect(filter.releaseBefore(toolItem("tool-1"), 5)).toEqual([]);
    expect(filter(turnItem("Done.\n\nMore"), 500)).toBeNull();
    expect(filter.releaseBefore(turnItem("thinking", true, "reasoning"), 505)).toEqual([]);
    const whole = makeAssistantStreamingFilter("turn");
    expect(whole(turnItem("partial"), 0)).toBeNull();
    expect(whole.releaseBefore(toolItem("tool-1"), 5)).toEqual([]);
  });

  it("shows nothing of a Computer Use end marker, but a reply that quotes one", () => {
    const filter = makeAssistantStreamingFilter("paragraph");
    expect(filter(message("::browser-"), 0)).toBeNull();
    expect(filter(message('::browser-complete{title="Checked {a} and'), 100)).toBeNull();
    expect(filter.releaseBefore(toolItem("tool-1"), 150)).toEqual([]);
    const marker = '::browser-complete{title="Checked {a} and {b}"}\n';
    expect(filter(message(marker, false), 200)).toBeNull();
    expect(filter(turnItem(marker, false), 200)).toBeNull();
    expect(makeAssistantStreamingFilter("turn")(message(marker, false), 0)).toBeNull();
    for (const text of ['::browser-complete{title="A"} ends it.', ":", ""]) {
      const reply = message(text, false);
      expect(filter(reply, 300)).toBe(reply);
    }
  });

  it("delivers completed paragraphs, coalesces rapid updates, and flushes final text", () => {
    const filter = makeAssistantStreamingFilter("paragraph");
    expect(filter(message("First"), 0)).toBeNull();
    expect(filter(message("First\n\nSec"), 10)).toMatchObject({ message: { text: "First\n\n" } });
    expect(filter(message("First\n\nSecond\n\nThi"), 100)).toBeNull();
    expect(filter(message("First\n\nSecond\n\nThird"), 410)).toMatchObject({
      message: { text: "First\n\nSecond\n\n" },
    });
    const final = message("First\n\nSecond\n\nThird", false);
    expect(filter(final, 420)).toBe(final);
  });
  it("keeps code fences intact", () => {
    expect(splitBufferedAssistantText("Intro\n\n```ts\nx()\n\n")).toEqual({
      ready: "Intro\n\n",
      rest: "```ts\nx()\n\n",
    });
    expect(splitBufferedAssistantText("```ts\nx()\n```\nrest")).toEqual({
      ready: "```ts\nx()\n```\n",
      rest: "rest",
    });
  });
  it("goes on after a line that starts with code between ``` marks", () => {
    expect(splitBufferedAssistantText("```npm i``` installs it.\n\nThen ru")).toEqual({
      ready: "```npm i``` installs it.\n\n",
      rest: "Then ru",
    });
  });
  it("holds streaming text until the full response completes", () => {
    const running = message("partial");
    const final = message("complete", false);
    const buffered = makeAssistantStreamingFilter("turn");
    expect(buffered(running, 0)).toBeNull();
    expect(buffered(message("First\n\nSecond\n\n"), 500)).toBeNull();
    expect(buffered(final, 501)).toBe(final);
  });

  it.each(["assistant_message", "reasoning"] as const)(
    "buffers %s at paragraph boundaries and flushes the final item",
    (type) => {
      const item = (text: string, streaming = true) => turnItem(text, streaming, type);
      const filter = makeAssistantStreamingFilter("paragraph");
      expect(filter(item("First"), 0)).toBeNull();
      expect(filter(item("First\n\nSec"), 10)).toMatchObject({
        turnItem: { text: "First\n\n", streaming: true, type },
      });
      expect(filter(item("First\n\nSecond\n\nThi"), 100)).toBeNull();
      expect(filter(item("First\n\nSecond\n\nThi"), 410)).toMatchObject({
        turnItem: { text: "First\n\nSecond\n\n", streaming: true },
      });
      const final = item("First\n\nSecond\n\nThird", false);
      expect(filter(final, 420)).toBe(final);

      const buffered = makeAssistantStreamingFilter("turn");
      expect(buffered(item("First\n\nSecond"), 0)).toBeNull();
      expect(buffered(final, 1)).toBe(final);
    },
  );

  it.each(["turn", "paragraph"] as const)(
    "suppresses running assistant nodes in %s mode while delivering tool and completed nodes",
    (mode) => {
      const filter = makeAssistantStreamingFilter(mode);
      const running: Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "node.updated" }> = {
        type: "node.updated",
        driver: ProviderDriverKind.make("codex"),
        node: {
          id: NodeId.make("node"),
          threadId: ThreadId.make("thread"),
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("root"),
          kind: "assistant_message",
          status: "running",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: null,
          completedAt: null,
        },
      };
      expect(filter(running, 0)).toBeNull();
      const completed = { ...running, node: { ...running.node, status: "completed" as const } };
      expect(filter(completed, 1)).toBe(completed);
      const tool = { ...running, node: { ...running.node, kind: "tool_call" as const } };
      expect(filter(tool, 2)).toBe(tool);
    },
  );
});

it("holds a streamed section heading until its content has a boundary", () => {
  expect(splitBufferedAssistantText("Intro\n\n## Results\n\n")).toEqual({
    ready: "Intro\n\n",
    rest: "## Results\n\n",
  });
  expect(splitBufferedAssistantText("**Results**\n\nBody\n\nNext")).toEqual({
    ready: "**Results**\n\nBody\n\n",
    rest: "Next",
  });
});
