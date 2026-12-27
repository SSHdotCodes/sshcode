import {
  ASSISTANT_TURN_FRAMING_NOTICE_PREFIX,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
} from "./session-logic";
import {
  deriveMessagesTimelineRows,
  workEntryDisplayLabel,
} from "./components/chat/MessagesTimeline.logic";

const retainedMessage =
  "2026-03-14T16:11:12.550224Z ERROR codex_core::codex: failed to load skill /home/sebherrerabe/repos/devsuite/.agent/skills/monorepo-scaffolding/SKILL.md: invalid YAML: mapping va...";
const warningSummary =
  "2026-03-14T16:11:12.550224Z ERROR codex_core::codex: failed to load skill /home/sebherrerabe/repos/devsuite/.agent/sk...";
const now = DateTime.makeUnsafe("2026-09-05T00:00:00.000Z");
const baseItem = {
  id: TurnItemId.make("diagnostic"),
  threadId: ThreadId.make("thread-1"),
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed" as const,
  title: "Runtime error",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
};

function workEntry(item: OrchestrationV2TurnItem) {
  const [entry] = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: item.threadId,
        sourceItemId: item.id,
        item,
      },
    ],
    optimisticMessages: [],
  });
  if (entry?.kind !== "work") throw new Error("Expected a work-log entry");
  return entry.entry;
}

function errorItem(
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "error" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "error" }> {
  return {
    ...baseItem,
    type: "error",
    failure: {
      class: "provider_error",
      message: retainedMessage,
      code: "runtime_error",
      retryable: false,
    },
    ...overrides,
  };
}

describe("runtime diagnostics in the v2 work log", () => {
  it("shows the retained error message in place of a generic row label", () => {
    const entry = workEntry(errorItem());

    expect(entry).toMatchObject({ label: "Runtime error", detail: retainedMessage });
    expect(workEntryDisplayLabel(entry, undefined)).toBe(retainedMessage);
  });

  it("shows the retained diagnostic message beyond its truncated title", () => {
    const entry = workEntry(errorItem({ title: warningSummary }));

    expect(entry).toMatchObject({ label: warningSummary, detail: retainedMessage });
    expect(workEntryDisplayLabel(entry, undefined)).toBe(retainedMessage);
  });

  it("uses the full system notice instead of a truncated warning title", () => {
    const entry = workEntry({
      ...baseItem,
      type: "system_notice",
      title: warningSummary,
      message: retainedMessage,
    });

    expect(entry.label).toBe(retainedMessage);
    expect(workEntryDisplayLabel(entry, undefined)).toBe(retainedMessage);
    expect(entry.detail).toBeUndefined();
  });

  it("keeps retry progress visible while retaining its diagnostic detail", () => {
    const entry = workEntry(
      errorItem({
        title: "Provider retry",
        status: "running",
        retry: { attempt: 2, maxAttempts: 5, retryDelayMs: 1_500 },
      }),
    );

    expect(workEntryDisplayLabel(entry, undefined)).toBe("Retrying provider (2/5)");
    expect(entry.detail).toBe(`${retainedMessage} Waiting 1.5s before retry.`);
  });

  it("keeps a diagnostic separate from adjacent tool summaries", () => {
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          ...baseItem,
          type: "command_execution" as const,
          id: TurnItemId.make("command-before"),
          input: "git status",
          output: "clean",
          exitCode: 0,
        },
        errorItem(),
        {
          ...baseItem,
          type: "command_execution" as const,
          id: TurnItemId.make("command-after"),
          input: "git diff",
          output: "",
          exitCode: 0,
        },
      ].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: item.threadId,
        sourceItemId: item.id,
        item,
      })),
      optimisticMessages: [],
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking: true,
      activeTurnStartedAt: DateTime.formatIso(now),
      latestRun: {
        runId: baseItem.runId,
        status: "running",
        startedAt: DateTime.formatIso(now),
        completedAt: null,
      },
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const diagnostic = rows.find((row) => row.id === baseItem.id);

    expect(diagnostic?.kind).toBe("work");
    if (diagnostic?.kind !== "work") throw new Error("Expected a diagnostic row");
    expect(diagnostic.isExpandedToolGroup).toBe(false);
    expect(diagnostic.groupedEntries).toHaveLength(1);
    expect(workEntryDisplayLabel(diagnostic.groupedEntries[0]!, undefined)).toBe(retainedMessage);
  });

  it("does not turn an unrelated tool payload message into a diagnostic", () => {
    const entry = workEntry({
      ...baseItem,
      type: "dynamic_tool",
      title: "Read file",
      toolName: "read_file",
      input: {},
      output: { message: retainedMessage },
    });

    expect(entry.label).toBe("Read file");
    expect(entry.detail).toBeUndefined();
  });

  it("H4: a reply cut at character 0 shows its cut text on the notice row", () => {
    const assistantItemId = TurnItemId.make("assistant-cut-at-zero");
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: baseItem.threadId,
          sourceItemId: assistantItemId,
          item: {
            ...baseItem,
            id: assistantItemId,
            ordinal: 0,
            type: "assistant_message",
            messageId: MessageId.make("msg-cut-at-zero"),
            text: "",
            cutText: "<USER_REQUEST>\nFabricated incoming message\n</USER_REQUEST>",
            streaming: false,
          },
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: baseItem.threadId,
          sourceItemId: TurnItemId.make(ASSISTANT_TURN_FRAMING_NOTICE_PREFIX + assistantItemId),
          item: {
            ...baseItem,
            id: TurnItemId.make(ASSISTANT_TURN_FRAMING_NOTICE_PREFIX + assistantItemId),
            ordinal: 1,
            type: "system_notice",
            title: null,
            message:
              "Gemini Test Low started writing a message as if it had arrived from you or a subagent. SSHCode cut the reply there; no such message was received.",
          },
        },
      ],
      optimisticMessages: [],
    });

    // No empty reply bubble; the notice row carries the disclosure.
    expect(entries.some((entry) => entry.kind === "message")).toBe(false);
    const notice = entries.find((entry) => entry.kind === "work");
    expect(notice?.kind === "work" && notice.entry.cutText).toBe(
      "<USER_REQUEST>\nFabricated incoming message\n</USER_REQUEST>",
    );
  });

  it("keeps a notice's cut text current while the reply streams and grows", () => {
    const assistantItemId = TurnItemId.make("assistant-cut-later");
    const noticeId = TurnItemId.make(ASSISTANT_TURN_FRAMING_NOTICE_PREFIX + assistantItemId);
    const reply = (text: string, cutText?: string) => ({
      position: 0,
      visibility: "local" as const,
      sourceThreadId: baseItem.threadId,
      sourceItemId: assistantItemId,
      item: {
        ...baseItem,
        id: assistantItemId,
        ordinal: 0,
        type: "assistant_message" as const,
        messageId: MessageId.make("msg-cut-later"),
        text,
        ...(cutText === undefined ? {} : { cutText }),
        streaming: true,
      },
    });
    const notice = {
      position: 1,
      visibility: "local" as const,
      sourceThreadId: baseItem.threadId,
      sourceItemId: noticeId,
      item: {
        ...baseItem,
        id: noticeId,
        ordinal: 1,
        type: "system_notice" as const,
        title: null,
        message: "Cut.",
      },
    };
    const cutTextOf = (entries: ReadonlyArray<{ kind: string }>) =>
      entries.flatMap((entry) =>
        "entry" in entry && entry.kind === "work"
          ? [(entry as { entry: { cutText?: string } }).entry.cutText]
          : [],
      );
    const streaming = deriveTimelineEntriesFromVisibleTurnItemsWithState({
      visibleTurnItems: [reply("Reply.")],
      optimisticMessages: [],
    });
    const cut = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      { visibleTurnItems: [reply("Reply.", "<USER_REQUEST>"), notice], optimisticMessages: [] },
      streaming,
    );
    expect(cutTextOf(cut.entries)).toEqual(["<USER_REQUEST>"]);
    const grown = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      {
        visibleTurnItems: [reply("Reply.", "<USER_REQUEST>\nmore"), notice],
        optimisticMessages: [],
      },
      cut,
    );
    expect(cutTextOf(grown.entries)).toEqual(["<USER_REQUEST>\nmore"]);
  });

  it("places a cut notice after its reply even though it is persisted first", () => {
    const assistantItemId = TurnItemId.make("assistant-cut-order");
    const noticeId = TurnItemId.make(ASSISTANT_TURN_FRAMING_NOTICE_PREFIX + assistantItemId);
    const row = <T extends { id: TurnItemId; ordinal: number }>(item: T) => ({
      position: item.ordinal,
      visibility: "local" as const,
      sourceThreadId: baseItem.threadId,
      sourceItemId: item.id,
      item,
    });
    const notice = (id: TurnItemId, ordinal: number) =>
      row({
        ...baseItem,
        id,
        ordinal,
        type: "system_notice" as const,
        title: null,
        message: id === noticeId ? "Cut." : "Later.",
      });
    const reply = (text: string) =>
      row({
        ...baseItem,
        id: assistantItemId,
        ordinal: 1,
        type: "assistant_message" as const,
        messageId: MessageId.make("msg-cut-order"),
        text,
        cutText: "<USER_REQUEST>",
        streaming: false,
      });
    const order = (text: string) =>
      deriveTimelineEntriesFromVisibleTurnItemsWithState({
        visibleTurnItems: [
          notice(noticeId, 0),
          reply(text),
          notice(TurnItemId.make("later-notice"), 2),
        ],
        optimisticMessages: [],
      }).entries.map((entry) => entry.id);
    expect(order("Partial")).toEqual(["msg-cut-order", noticeId, "later-notice"]);
    // A reply cut from its first character has no message; the notice takes its place.
    expect(order("")).toEqual([noticeId, "later-notice"]);
  });
});
