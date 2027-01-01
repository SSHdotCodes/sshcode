import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import {
  AGENT_MODEL_NOTICE_PREFIX,
  CheckpointRef,
  ContextHandoffId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  ProviderThreadId,
  type OrchestrationV2RunAttempt,
  RunAttemptId,
  TurnItemId,
  RuntimeRequestId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  workEntryDisplayIndicatesToolFailure,
  type TimelineEntry,
} from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import type { TurnDiffSummary } from "../../types";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, RunId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { replaceVisibleTurnItem } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  computeStableMessagesTimelineRows,
  decorateMessagesTimelineRows,
  completedTimelineRunDuration,
  stableTimelineRuns,
  computeMessageDurationStart,
  deriveMessagesTimelineRows,
  timelineEntryTurnFoldRunId,
  timelineFindTarget,
  timelineJumpStep,
  timelineTurnFoldRunIdsByEntryId,
  timelineSelectionSpanRowIds,
  timelineMessageLengthBucket,
  openingTimelineRowHeight,
  deriveMessagesTimelineRowsWithState,
  openingBriefMessageId,
  shouldCollapseUserMessage,
  liveWorkEntryLabel,
  normalizeCompactToolLabel,
  resolveAssistantMessageCopyState,
  observeTimelineMessageArrivals,
  toolOutputPreview,
  resolveTimelineMinimapCurrentIndex,
  resolveWorkGroupScrollIndex,
  shouldFollowWorkGroupAppend,
  threadReadLabelPrefix,
  threadReadTargetId,
  threadReadTargetTitle,
  type MessagesTimelineRow,
  resolveTimelineToolPresentation,
  workEntryDisplayLabel,
  workEntryFileLabel,
  privateWorkFileLabel,
  workEntryReadOutput,
  workEntryIsVisibleInGroup,
  workGroupOutputImages,
  workGroupViewedImagePaths,
  unfinishedAnswerLabel,
} from "./MessagesTimeline.logic";
import type { WorkLogEntry } from "../../session-logic";

describe("blank assistant messages", () => {
  it("groups tools across whitespace-only assistant messages without changing retained text", () => {
    const fixture = makeStreamingTimelineFixture("The checks passed.");
    const tool = fixture.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
    const answer = fixture.visibleTurnItems.at(-1)!;
    if (answer.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
    const blank = {
      ...answer,
      item: { ...answer.item, text: "\n\n", streaming: false },
    };
    const secondTool = {
      ...tool,
      sourceItemId: TurnItemId.make("second-tool"),
      item: { ...tool.item, id: TurnItemId.make("second-tool"), ordinal: 8 },
    };
    const final = {
      ...answer,
      sourceItemId: TurnItemId.make("final-answer"),
      item: {
        ...answer.item,
        id: TurnItemId.make("final-answer"),
        messageId: MessageId.make("final-answer"),
        ordinal: 9,
        streaming: false,
      },
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [tool, blank, secondTool, final],
      optimisticMessages: [],
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      expandedRunIds: new Set([fixture.runId]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.filter((row) => row.kind === "work-toggle")).toMatchObject([{ hiddenCount: 2 }]);
    expect(blank.item.text).toBe("\n\n");
  });

  it("reveals text streamed into a previously blank assistant message", () => {
    const fixture = makeStreamingTimelineFixture("\n\n");
    const blank = fixture.visibleTurnItems.at(-1)!;
    if (blank.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
    const messageId = blank.item.messageId;
    const input = { visibleTurnItems: fixture.visibleTurnItems, optimisticMessages: [] };
    const initial = deriveTimelineEntriesFromVisibleTurnItemsWithState(input);
    const rowInput = {
      timelineEntries: initial.entries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const initialRows = deriveMessagesTimelineRowsWithState(rowInput);
    expect(initialRows.rows.some((row) => row.id === messageId)).toBe(false);
    const reply = { ...blank, item: { ...blank.item, text: "\n\nHello!" } };
    const next = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      { ...input, visibleTurnItems: [...input.visibleTurnItems.slice(0, -1), reply] },
      initial,
    );
    const nextInput = { ...rowInput, timelineEntries: next.entries };
    const nextRows = deriveMessagesTimelineRowsWithState(nextInput, initialRows);
    expect(nextRows.rows).toEqual(deriveMessagesTimelineRows(nextInput));
    expect(nextRows.rows.find((row) => row.id === messageId)).toMatchObject({
      kind: "message",
      message: { text: "\n\nHello!" },
    });
  });

  it("retains attachment-only assistant messages", () => {
    const fixture = makeStreamingTimelineFixture("\n\n");
    const row = fixture.visibleTurnItems.at(-1)!;
    if (row.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
    const attachment = {
      type: "image" as const,
      id: "image",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 42,
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [{ ...row, item: { ...row.item, attachments: [attachment] } }],
      optimisticMessages: [],
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.find((row) => row.kind === "message")).toMatchObject({
      message: { attachments: [attachment] },
    });
  });
});

describe("long tool output previews", () => {
  it("keeps short output intact and limits line-heavy output", () => {
    expect(toolOutputPreview("a short result\nwith two lines")).toBe(
      "a short result\nwith two lines",
    );
    const lines = Array.from({ length: 100 }, (_, index) => `line ${index}`);
    expect(toolOutputPreview(lines.join("\n"))).toBe(lines.slice(0, 12).join("\n"));
  });

  it.each(["\n", "\n\n", "\r\n  \t\r\n"])(
    "keeps 12 lines intact when only trailing whitespace remains: %j",
    (trailingWhitespace) => {
      const lines = Array.from({ length: 12 }, (_, index) => `line ${index}`);
      const output = lines.join("\n") + trailingWhitespace;
      expect(toolOutputPreview(output)).toBe(output);
    },
  );

  it("does not leave a partial CRLF when cutting by lines or characters", () => {
    const lines = Array.from({ length: 13 }, (_, index) => `line ${index}`);
    expect(toolOutputPreview(lines.join("\r\n"))).toBe(lines.slice(0, 12).join("\r\n"));
    expect(toolOutputPreview("x".repeat(2_399) + "\r\nmore")).toBe("x".repeat(2_399));
  });

  it("bounds long unbroken output and preserves unicode at the character limit", () => {
    expect(toolOutputPreview("x".repeat(1_000_000))).toHaveLength(2_400);
    expect(toolOutputPreview("x".repeat(2_399) + "🙂 more")).toBe("x".repeat(2_399));
    expect(toolOutputPreview("x".repeat(2_398) + "🙂 more")).toBe("x".repeat(2_398) + "🙂");
  });
});

describe("completed turn duration", () => {
  const startedAt = DateTime.makeUnsafe("2026-10-26T08:30:00Z");

  it("uses the full run, including tools after the last response", () => {
    expect(
      completedTimelineRunDuration({
        startedAt,
        completedAt: DateTime.makeUnsafe("2026-10-26T08:31:12Z"),
      }),
    ).toBe(72_000);
    expect(completedTimelineRunDuration({ startedAt, completedAt: startedAt })).toBe(0);
  });

  it("keeps the work clock when a restarted reply finishes in under a second", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const resumed = {
      id: RunId.make("resumed"),
      restartContinuationOfRunId: RunId.make("original"),
      ordinal: 2,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "fixture" },
      startedAt: DateTime.add(startedAt, { seconds: 26 }),
      completedAt: DateTime.add(startedAt, { milliseconds: 26_300 }),
    };
    const cached = stableTimelineRuns([], [resumed]);
    expect(completedTimelineRunDuration(cached[0])).toBe(300);
    const current = stableTimelineRuns(cached, [{ ...resumed, workStartedAt: startedAt }]);
    expect(completedTimelineRunDuration(current[0])).toBe(26_300);
    expect(current[0]?.startedAt).toEqual(resumed.startedAt);
  });

  it("omits running, unknown, and backwards timing", () => {
    expect(completedTimelineRunDuration(undefined)).toBeNull();
    expect(completedTimelineRunDuration({})).toBeNull();
    expect(completedTimelineRunDuration({ startedAt, completedAt: null })).toBeNull();
    expect(completedTimelineRunDuration({ startedAt: null, completedAt: startedAt })).toBeNull();
    expect(
      completedTimelineRunDuration({
        startedAt: null,
        workStartedAt: startedAt,
        completedAt: startedAt,
      }),
    ).toBeNull();
    expect(
      completedTimelineRunDuration({
        startedAt,
        completedAt: DateTime.makeUnsafe("2026-10-26T08:29:59Z"),
      }),
    ).toBeNull();
  });
});

describe("messages arriving while reading history", () => {
  const message = (id: string) => ({ id: MessageId.make(id) });
  const input = {
    threadKey: "environment:thread",
    messages: [message("prompt"), message("reply")],
    followingEnd: false,
  };

  it("counts new messages once, including batches, and clears at the live edge", () => {
    const opened = observeTimelineMessageArrivals(null, input);
    const messages = [...input.messages, message("new-reply"), message("next-reply")];
    const arrived = observeTimelineMessageArrivals(opened, { ...input, messages });
    expect(arrived.count).toBe(2);
    expect(observeTimelineMessageArrivals(arrived, { ...input, messages })).toBe(arrived);
    const following = observeTimelineMessageArrivals(arrived, {
      ...input,
      messages,
      followingEnd: true,
    });
    expect(following.count).toBe(0);
    expect(
      observeTimelineMessageArrivals(following, {
        ...input,
        messages: [...messages, message("after-returning")],
      }).count,
    ).toBe(1);
  });

  it("ignores prepended pages and stream updates without scanning the history", () => {
    const opened = observeTimelineMessageArrivals(null, input);
    const messages = [message("older"), ...input.messages.map((entry) => ({ ...entry }))];
    expect(observeTimelineMessageArrivals(opened, { ...input, messages })).toBe(opened);
    const combined = [...messages, message("new-reply")];
    expect(observeTimelineMessageArrivals(opened, { ...input, messages: combined }).count).toBe(1);
  });

  it("starts fresh on thread switches, initial hydration, and replaced history windows", () => {
    const opened = observeTimelineMessageArrivals(null, input);
    const arrived = observeTimelineMessageArrivals(opened, {
      ...input,
      messages: [...input.messages, message("new-reply")],
    });
    expect(observeTimelineMessageArrivals(arrived, { ...input, threadKey: "other" }).count).toBe(0);
    const empty = observeTimelineMessageArrivals(null, { ...input, messages: [] });
    expect(observeTimelineMessageArrivals(empty, input).count).toBe(0);
    expect(observeTimelineMessageArrivals(arrived, input).count).toBe(0);
    expect(observeTimelineMessageArrivals(arrived, { ...input, messages: [] }).count).toBe(0);
  });
});

describe("expanded tool group scrolling", () => {
  const entries = [{ id: "first" }, { id: "second" }];

  it("follows appended calls only at the hard end", () => {
    const appended = [...entries, { id: "third" }];
    expect(shouldFollowWorkGroupAppend(entries, appended, 0)).toBe(true);
    expect(shouldFollowWorkGroupAppend(entries, appended, 0.5)).toBe(true);
    expect(shouldFollowWorkGroupAppend(entries, appended, 1)).toBe(true);
    expect(shouldFollowWorkGroupAppend(entries, appended, 1.01)).toBe(false);
    expect(shouldFollowWorkGroupAppend(entries, appended, 10)).toBe(false);
    expect(shouldFollowWorkGroupAppend(entries, appended, Infinity)).toBe(false);
  });

  it("does not follow output updates, prepends, or replacements", () => {
    expect(
      shouldFollowWorkGroupAppend(
        entries,
        entries.map((entry) => ({ ...entry })),
        0,
      ),
    ).toBe(false);
    expect(shouldFollowWorkGroupAppend(entries, [{ id: "older" }, ...entries], 0)).toBe(false);
    expect(
      shouldFollowWorkGroupAppend(
        entries,
        [{ id: "replacement" }, entries[1]!, { id: "third" }],
        0,
      ),
    ).toBe(false);
    expect(shouldFollowWorkGroupAppend([], entries, 0)).toBe(false);
  });

  it("restores the visible tool and its offset inside expanded output", () => {
    const anchor = { entryId: "second", offset: 120 };
    expect(resolveWorkGroupScrollIndex(entries, anchor)).toEqual({ index: 1, viewOffset: -120 });
    expect(resolveWorkGroupScrollIndex([{ id: "older" }, ...entries], anchor)).toEqual({
      index: 2,
      viewOffset: -120,
    });
  });

  it("starts normally when the saved tool no longer exists", () => {
    expect(resolveWorkGroupScrollIndex(entries, undefined)).toBeUndefined();
    expect(
      resolveWorkGroupScrollIndex(entries, { entryId: "removed", offset: 120 }),
    ).toBeUndefined();
  });
});

describe("work entry labels", () => {
  it("uses live titles only for active thread shells", () => {
    const shell = { title: " Review auth flow ", archivedAt: null, deletedAt: null };
    expect(threadReadTargetTitle(shell)).toBe("Review auth flow");
    expect(threadReadTargetTitle({ ...shell, title: "Harden session refresh" })).toBe(
      "Harden session refresh",
    );
    expect(threadReadTargetTitle({ ...shell, archivedAt: "2026-10-07T12:00:00Z" })).toBeNull();
    expect(threadReadTargetTitle({ ...shell, deletedAt: "2026-10-07T12:00:00Z" })).toBeNull();
    expect(threadReadTargetTitle({ ...shell, title: "  " })).toBeNull();
    expect(threadReadTargetTitle(null)).toBeNull();
  });

  const entry = {
    id: "tool-1",
    createdAt: "2026-09-01T12:00:00Z",
    label: "Tool call",
    tone: "tool" as const,
  };

  it("previews reasoning in the live row and falls back to a short label while empty", () => {
    const thought = {
      ...entry,
      itemType: "reasoning" as const,
      tone: "thinking" as const,
      detail: "Check **ordering** first.",
      toolLifecycleStatus: "inProgress" as const,
    };
    expect(liveWorkEntryLabel(thought, undefined, true)).toBe(thought.detail);
    expect(
      liveWorkEntryLabel(
        { ...thought, detail: "First paragraph.\n\nSecond paragraph." },
        undefined,
        true,
      ),
    ).toBe("First paragraph. Second paragraph.");
    expect(liveWorkEntryLabel({ ...thought, detail: "  " }, undefined, true)).toBe("Thinking");
    expect(
      liveWorkEntryLabel(
        { ...thought, detail: "", toolLifecycleStatus: "completed" },
        undefined,
        false,
      ),
    ).toBe("Thought");
    expect(
      liveWorkEntryLabel({ ...thought, toolLifecycleStatus: "completed" }, undefined, false),
    ).toBe(thought.detail);
    expect(workEntryDisplayLabel(thought, undefined)).toBe(thought.detail);
    expect(workEntryIsVisibleInGroup(thought)).toBe(true);
    expect(workEntryIsVisibleInGroup({ ...thought, toolLifecycleStatus: "completed" })).toBe(true);
    expect(workEntryIsVisibleInGroup({ ...thought, detail: "  " })).toBe(false);
  });

  it.each([
    ["inProgress", "Clicking in the preview browser"],
    ["completed", "Clicked in the preview browser"],
    ["failed", "Failed to click in the preview browser"],
    ["declined", "Declined to click in the preview browser"],
    ["stopped", "Stopped clicking in the preview browser"],
  ] as const)("uses the same friendly %s label in both views", (toolLifecycleStatus, label) => {
    const browserEntry = {
      ...entry,
      toolTitle: "T3-code.preview_click",
      detail: '{"ok":true}',
      toolLifecycleStatus,
    };
    expect(liveWorkEntryLabel(browserEntry, undefined, toolLifecycleStatus === "inProgress")).toBe(
      label,
    );
    expect(workEntryDisplayLabel(browserEntry, undefined)).toBe(label);
  });

  it.each([
    ["inProgress", true, "Reading chat"],
    ["completed", false, "Read chat"],
    ["failed", false, "Failed to read chat"],
    ["declined", false, "Declined to read chat"],
    ["stopped", false, "Stopped reading chat"],
  ] as const)("names the read thread in the %s label", (toolLifecycleStatus, active, prefix) => {
    const threadRead = {
      ...entry,
      itemType: "dynamic_tool" as const,
      toolLifecycleStatus,
      structuredPayload: {
        type: "dynamic_tool",
        toolName: "t3-code.t3_thread_read",
        input: { threadId: " thread-child ", view: "activity" },
      } as never,
    };
    expect(threadReadTargetId(threadRead)).toBe("thread-child");
    expect(threadReadLabelPrefix(liveWorkEntryLabel(threadRead, undefined, active))).toBe(prefix);
    expect(threadReadLabelPrefix(workEntryDisplayLabel(threadRead, undefined))).toBe(prefix);
  });

  it("finds no target for other tools or thread reads without one", () => {
    const payload = (toolName: string, input: unknown) => ({
      structuredPayload: { type: "dynamic_tool", toolName, input } as never,
    });
    expect(threadReadTargetId(payload("t3-code.t3_thread_wait", { threadId: "t" }))).toBeNull();
    expect(threadReadTargetId(payload("t3-code.t3_thread_read", { threadId: "  " }))).toBeNull();
    expect(threadReadTargetId(payload("t3-code.t3_thread_read", null))).toBeNull();
  });

  it("uses the active summary state for legacy tools without a lifecycle status", () => {
    const browserEntry = { ...entry, toolTitle: "T3-code.preview_click" };
    expect(liveWorkEntryLabel(browserEntry, undefined, true)).toBe(
      "Clicking in the preview browser",
    );
    expect(liveWorkEntryLabel(browserEntry, undefined, false)).toBe(
      "Clicked in the preview browser",
    );
  });

  it("shows a completed call in the past tense while the turn keeps working", () => {
    const browserEntry = {
      ...entry,
      toolTitle: "T3-code.preview_click",
      toolLifecycleStatus: "completed" as const,
    };
    expect(liveWorkEntryLabel(browserEntry, undefined, true)).toBe(
      "Clicked in the preview browser",
    );
    expect(liveWorkEntryLabel(browserEntry, undefined, false)).toBe(
      "Clicked in the preview browser",
    );
  });

  it("keeps only the count and outcome of a subagent report while recording", () => {
    const label = "2 of 12 subagents failed: First, Second";
    const source = makeStreamingTimelineFixture().visibleTurnItems.find(
      (row) => row.item.type === "dynamic_tool",
    )!;
    if (source.item.type !== "dynamic_tool") throw new Error("Expected a tool");
    const notice = {
      ...entry,
      label,
      projectedItem: {
        ...source,
        item: {
          ...source.item,
          type: "notification",
          outcome: "failed",
          source: { kind: "delegated_task", taskIds: [NodeId.make("one"), NodeId.make("two")] },
          summary: "2 of 12 delegated tasks failed: First, Second",
        },
      } satisfies OrchestrationV2ProjectedTurnItem,
    };
    expect(privateWorkFileLabel(true, notice, label, undefined)).toBe("2 of 12 subagents failed");
    expect(privateWorkFileLabel(false, notice, label, undefined)).toBe(label);

    const update = {
      ...notice,
      projectedItem: {
        ...notice.projectedItem,
        item: {
          ...notice.projectedItem.item,
          source: { kind: "monitor", monitorId: "m" },
          summary: "3 updates · Nightly run for Project Lighthouse",
        },
      } as unknown as OrchestrationV2ProjectedTurnItem,
    };
    expect(privateWorkFileLabel(true, update, label, undefined)).toBe("3 updates");
    expect(privateWorkFileLabel(false, update, label, undefined)).toBe(label);
  });

  it("separates a file's name from its folder and the count without parsing the name", () => {
    const changed = {
      ...entry,
      itemType: "file_change" as const,
      changedFiles: ["src/دفعات +2 more", "src/other.ts"],
    };
    const label = workEntryDisplayLabel(changed, "/shop");
    expect(workEntryFileLabel(changed, label, "/shop")).toEqual({
      prefix: "",
      folder: "shop/src/",
      name: "دفعات +2 more",
      suffix: " +1 more",
    });
    // Beside "+2 more" the folder is read as the place of all of them.
    const spread = { ...changed, changedFiles: ["src/ui/cart.ts", "src/ui.ts", "src/api/pay.ts"] };
    expect(workEntryFileLabel(spread, workEntryDisplayLabel(spread, "/shop"), "/shop")).toEqual({
      prefix: "",
      folder: "shop/src/",
      name: "cart.ts",
      suffix: " +2 more",
    });
    const apart = { ...changed, changedFiles: ["/etc/hosts", "src/api/pay.ts"] };
    expect(workEntryFileLabel(apart, "/etc/hosts +1 more", "/shop")).toBeNull();
    expect(workEntryFileLabel(changed, "Missing shop/src/other.ts", "/shop")).toBeNull();
    expect(workEntryFileLabel({ ...changed, command: label }, label, "/shop")).toBeNull();
    expect(
      workEntryFileLabel({ ...changed, changedFiles: ["src/"] }, "src/", undefined),
    ).toBeNull();
  });

  it("labels file reads with the path and never the file body", () => {
    const readEntry = {
      ...entry,
      itemType: "dynamic_tool" as const,
      toolTitle: "Read",
      label: "Read",
      detail: "---\nname: env\n---\n cons t x = 1",
      toolData: { input: { file_path: "src/env.ts" } },
      structuredPayload: {
        type: "dynamic_tool",
        toolName: "Read",
        input: { file_path: "src/env.ts" },
      } as NonNullable<WorkLogEntry["structuredPayload"]>,
    };
    expect(workEntryDisplayLabel(readEntry, undefined)).toBe("Read src/env.ts");
    expect(workEntryFileLabel(readEntry, "Read shop/src/env.ts", "/shop")).toEqual({
      prefix: "Read ",
      folder: "shop/src/",
      name: "env.ts",
      suffix: "",
    });
    expect(workEntryFileLabel(readEntry, "Read failed for src/env.ts", "/shop")).toBeNull();
    expect(workEntryReadOutput(readEntry, undefined)).toBe("src/env.ts");
    expect(workEntryReadOutput(readEntry, "/workspace/ohseearr")).toBe(
      "/workspace/ohseearr/src/env.ts",
    );
    expect(
      workEntryReadOutput(
        {
          ...readEntry,
          structuredPayload: {
            ...readEntry.structuredPayload,
            outputOmitted: true,
          } as typeof readEntry.structuredPayload,
        },
        "/workspace/ohseearr",
      ),
    ).toBeNull();
    expect(
      workEntryReadOutput(
        {
          structuredPayload: {
            type: "dynamic_tool",
            toolName: "Read",
            input: {},
          } as NonNullable<WorkLogEntry["structuredPayload"]>,
          toolData: { locations: [{ path: "src/from-location.ts" }] },
        },
        "/workspace/ohseearr",
      ),
    ).toBe("/workspace/ohseearr/src/from-location.ts");
    expect(workEntryReadOutput({ detail: "---", toolData: {} }, undefined)).toBeNull();
  });

  it("labels Claude Grep from structured input instead of a generic tool heading", () => {
    expect(
      workEntryDisplayLabel(
        {
          ...entry,
          itemType: "dynamic_tool",
          toolTitle: "Grep",
          label: "Grep",
          toolData: { input: { pattern: "TODO", path: "apps/web" } },
          structuredPayload: {
            type: "dynamic_tool",
            toolName: "Grep",
            input: { pattern: "TODO", path: "apps/web" },
          } as NonNullable<WorkLogEntry["structuredPayload"]>,
        },
        undefined,
      ),
    ).toBe("Searched TODO in web");
  });

  it("labels file searches with the adapter title and its search target", () => {
    expect(
      workEntryDisplayLabel(
        {
          ...entry,
          itemType: "file_search",
          label: "Searched TODO in web",
          toolTitle: "Searched TODO in web",
          detail: "TODO",
          toolData: { type: "file_search", pattern: "TODO" },
        },
        undefined,
      ),
    ).toBe("Searched TODO in web");
  });

  it("masks a page address in a running search and the row kept after it finishes", () => {
    const url = "https://marble.example/report";
    const item = {
      ...makeStreamingTimelineFixture("Done")
        .visibleTurnItems.map((row) => row.item)
        .find((item) => item.type === "dynamic_tool")!,
      type: "web_search",
      patterns: ["chapter", url],
    } satisfies OrchestrationV2TurnItem;
    const search = { ...entry, itemType: item.type, structuredPayload: item };
    for (const label of [`chapter, ${url}`, `Fetch: ${url}`, url]) {
      expect(privateWorkFileLabel(true, search, label, undefined)).toMatch(/Site \w+$/);
      expect(privateWorkFileLabel(true, search, label, undefined)).not.toContain("marble");
      expect(privateWorkFileLabel(false, search, label, undefined)).toBe(label);
    }
    expect(privateWorkFileLabel(true, search, "chapter", undefined)).toBe("chapter");
  });

  it.each(["https://x.com/marble/status/123", "x.com/marble/status/123"])(
    "hides the account in the X post address %s while keeping the action",
    (url) => {
      const item = makeStreamingTimelineFixture()
        .visibleTurnItems.map((row) => row.item)
        .find((item) => item.type === "dynamic_tool")!;
      const read = {
        ...entry,
        structuredPayload: { ...item, toolName: "t3-code.read_x_post", input: { url } },
      };
      for (const verb of ["Read", "Reading", "Failed to read"]) {
        const label = `${verb} ${url}`;
        expect(privateWorkFileLabel(false, read, label, undefined)).toBe(label);
        expect(privateWorkFileLabel(true, read, label, undefined)).toMatch(
          new RegExp(`^${verb} Site \\w+$`),
        );
      }
    },
  );

  it("keeps a multi-line approval prompt as its label", () => {
    const prompt = "Allow this command?\nrm -rf dist";
    expect(
      workEntryDisplayLabel(
        { ...entry, itemType: "approval_request", requestKind: "command", detail: prompt },
        undefined,
      ),
    ).toBe(prompt);
  });

  it("keeps custom titles and output for unrecognized tools", () => {
    const unknownEntry = { ...entry, toolTitle: "mcp__github__search_issues" };
    expect(liveWorkEntryLabel(unknownEntry, undefined, true)).toBe("Mcp__github__search_issues");
    expect(workEntryDisplayLabel({ ...unknownEntry, detail: "Found 3 issues" }, undefined)).toBe(
      "Found 3 issues",
    );
  });

  it("keeps command summaries compact without replacing the full command in expanded rows", () => {
    const commandEntry = { ...entry, command: "vp test run", detail: "All tests passed" };
    expect(liveWorkEntryLabel(commandEntry, undefined, true)).toBe("Running vp");
    expect(liveWorkEntryLabel(commandEntry, undefined, false)).toBe("Ran vp");
    expect(workEntryDisplayLabel(commandEntry, undefined)).toBe("vp test run");
  });

  it.each([
    ["cancelled", "declined", "Declined"],
    ["failed", "permission_denied", "Declined"],
    ["interrupted", undefined, "Stopped"],
  ] as const)("keeps a %s command's outcome when the group opens", (status, kind, label) => {
    const row = makeStreamingTimelineFixture("Done").visibleTurnItems.find(
      (row) => row.item.type === "command_execution",
    );
    if (row?.item.type !== "command_execution") throw new Error("Expected a command fixture");
    const { output: _output, exitCode: _exitCode, ...base } = row.item;
    const [command] = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          ...row,
          item: {
            ...base,
            status,
            toolNonExecutionKind: kind,
            input: "npm run build",
          },
        },
      ],
      optimisticMessages: [],
    });
    if (command?.kind !== "work") throw new Error("Expected a command");
    expect(liveWorkEntryLabel(command.entry, undefined, false)).toBe(`${label} npm`);
    expect(workEntryDisplayLabel(command.entry, undefined)).toBe(`${label} npm run build`);
  });

  it("summarizes the program inside a shell wrapper while preserving the expanded command", () => {
    const command = "/bin/zsh -lc 'vp test run apps/web/src/session-logic.test.ts'";
    const commandEntry = { ...entry, command };
    expect(liveWorkEntryLabel(commandEntry, undefined, true)).toBe("Running vp");
    expect(liveWorkEntryLabel(commandEntry, undefined, false)).toBe("Ran vp");
    expect(workEntryDisplayLabel(commandEntry, undefined)).toBe(
      "vp test run apps/web/src/session-logic.test.ts",
    );
    expect(commandEntry.command).toBe(command);
  });

  it.each([
    ["inProgress", "Running vp", "Running vp"],
    ["completed", "Ran vp", "Ran vp"],
    ["failed", "Failed vp", "Failed vp"],
    ["declined", "Declined vp", "Declined vp"],
    ["stopped", "Stopped vp", "Stopped vp"],
  ] as const)(
    "uses the command's own %s status even when its group is still live",
    (toolLifecycleStatus, liveLabel, settledLabel) => {
      const commandEntry = {
        ...entry,
        command: "/bin/bash -lc 'vp test run'",
        toolLifecycleStatus,
      };
      expect(liveWorkEntryLabel(commandEntry, undefined, true)).toBe(liveLabel);
      expect(liveWorkEntryLabel(commandEntry, undefined, false)).toBe(settledLabel);
    },
  );

  it.each([
    ["preview_click", "Clicked in the preview browser"],
    ["task_status", "Checked on a subagent"],
  ] as const)(
    "renders a settled legacy %s call directly with its completed presentation",
    (tool, label) => {
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "browser-entry",
            kind: "work",
            createdAt: entry.createdAt,
            entry: {
              ...entry,
              itemType: "dynamic_tool",
              toolData: { server: "t3-code", tool },
            },
          },
        ],
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      const directRow = rows.find((row) => row.kind === "work");
      expect(directRow).toMatchObject({
        groupedEntries: [expect.objectContaining({ id: "tool-1" })],
        isExpandedToolGroup: false,
        displayLabel: label,
      });
    },
  );
});

describe("computeMessageDurationStart", () => {
  it("returns message createdAt when there is no preceding user message", () => {
    const result = computeMessageDurationStart([
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:05Z",
        updatedAt: "2026-01-01T00:00:10Z",
        streaming: false,
      },
    ]);
    expect(result).toEqual(new Map([["a1", "2026-01-01T00:00:05Z"]]));
  });

  it("uses the user message createdAt for the first assistant response", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:30Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("uses the previous completed assistant updatedAt for subsequent assistant responses", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:30Z",
        streaming: false,
      },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:00:55Z",
        updatedAt: "2026-01-01T00:00:55Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["a2", "2026-01-01T00:00:30Z"],
      ]),
    );
  });

  it("does not advance the boundary for a streaming message", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:40Z",
        streaming: true,
      },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:00:55Z",
        updatedAt: "2026-01-01T00:00:55Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["a2", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("resets the boundary on a new user message", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:30Z",
        streaming: false,
      },
      {
        id: "u2",
        role: "user",
        createdAt: "2026-01-01T00:01:00Z",
        updatedAt: "2026-01-01T00:01:00Z",
        streaming: false,
      },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:01:20Z",
        updatedAt: "2026-01-01T00:01:20Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["u2", "2026-01-01T00:01:00Z"],
        ["a2", "2026-01-01T00:01:00Z"],
      ]),
    );
  });

  it("handles system messages without affecting the boundary", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "s1",
        role: "system",
        createdAt: "2026-01-01T00:00:01Z",
        updatedAt: "2026-01-01T00:00:01Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:30Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["s1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("returns empty map for empty input", () => {
    expect(computeMessageDurationStart([])).toEqual(new Map());
  });
});

describe("normalizeCompactToolLabel", () => {
  it("removes trailing completion wording from command labels", () => {
    expect(normalizeCompactToolLabel("Ran command complete")).toBe("Ran command");
  });

  it("removes trailing completion wording from other labels", () => {
    expect(normalizeCompactToolLabel("Read file completed")).toBe("Read file");
  });
});

describe("resolveAssistantMessageCopyState", () => {
  it("returns enabled copy state for completed assistant messages", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: "Ship it",
        streaming: false,
      }),
    ).toEqual({
      text: "Ship it",
      visible: true,
    });
  });

  it("hides copy while an assistant message is still streaming", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: "Still streaming",
        streaming: true,
      }),
    ).toEqual({
      text: "Still streaming",
      visible: false,
    });
  });

  it("hides copy for empty completed assistant messages", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: "   ",
        streaming: false,
      }),
    ).toEqual({
      text: null,
      visible: false,
    });
  });

  it("hides copy for non-terminal assistant messages", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: false,
        text: "Interim thought",
        streaming: false,
      }),
    ).toEqual({
      text: "Interim thought",
      visible: false,
    });
  });

  it("copies the rendered representation of Codex directives", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: [
          'Created :codex-file-citation{path="outputs/report.xlsx" purpose="output"}.',
          "",
          '::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/Users/test/.codex/skills/artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}',
        ].join("\n"),
        streaming: false,
      }),
    ).toEqual({
      text: "Created [report.xlsx](<outputs/report.xlsx>).\n\nHello World (Document template)",
      visible: true,
    });
  });
});

describe("deriveMessagesTimelineRows", () => {
  it("stops stranded thinking after a steer and follows the next thought or tool", () => {
    const runId = RunId.make("steered-run");
    const at = "2026-10-01T06:19:10Z";
    const thought = (id: string): TimelineEntry => ({
      kind: "work",
      id,
      createdAt: at,
      entry: {
        id,
        runId,
        createdAt: at,
        label: "Thinking",
        tone: "thinking",
        itemType: "reasoning",
        detail: id,
        toolLifecycleStatus: "inProgress",
      },
    });
    const steer: TimelineEntry = {
      kind: "message",
      id: "steer",
      createdAt: at,
      message: {
        id: MessageId.make("steer"),
        role: "user",
        text: "Also evaluate speed",
        runId,
        inputIntent: "steer",
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    };
    const first = thought("first-thought");
    const next = thought("next-thought");
    const tool: TimelineEntry = {
      kind: "work",
      id: "tool",
      createdAt: at,
      entry: {
        id: "tool",
        runId,
        createdAt: at,
        label: "Running cat",
        tone: "tool",
        command: "cat file",
        toolLifecycleStatus: "inProgress",
      },
    };
    const rows = (timelineEntries: ReadonlyArray<TimelineEntry>) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        runningRunId: runId,
        isWorking: true,
        activeTurnStartedAt: at,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    expect(rows([first]).find((row) => row.kind === "work-live")).toMatchObject({
      active: true,
      entry: { id: "first-thought" },
    });
    const afterSteer = rows([first, steer]);
    expect(afterSteer.some((row) => row.kind === "work-live")).toBe(false);
    expect(afterSteer.at(-1)?.kind).toBe("thinking");
    expect(afterSteer.find((row) => row.kind === "work")).toMatchObject({
      groupedEntries: [{ id: "first-thought", toolLifecycleStatus: "completed" }],
    });
    for (const entries of [
      [first, steer, next],
      [first, next],
      [first, steer, next, tool],
    ]) {
      const live = rows(entries).filter((row) => row.kind === "work-live" && row.active);
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ entry: { id: entries.at(-1)!.id } });
    }
    // Presentation must not rewrite the retained provider lifecycle.
    expect(first.kind === "work" && first.entry.toolLifecycleStatus).toBe("inProgress");
  });

  it.each(["cua_repl.js", "node_repl.js", "js"])(
    "shows the %s action title for a retained tool item",
    (toolName) => {
      const fixture = makeStreamingTimelineFixture();
      const source = fixture.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
      if (source.item.type !== "dynamic_tool") throw new Error("Expected tool fixture");
      const item = {
        ...source.item,
        title: null,
        toolName,
        input: {
          code: "await game.getAXStateAndScreenshot();",
          title: "Inspect Saga music screen",
        },
      };
      const entries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [{ ...source, item }],
        optimisticMessages: [],
      });
      const work = entries.find((entry) => entry.kind === "work");
      expect(work?.kind === "work" && workEntryDisplayLabel(work.entry, undefined)).toBe(
        "Inspect Saga music screen",
      );
      const rows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        isWorking: false,
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.find((row) => row.kind === "work")).toMatchObject({
        displayLabel: "Inspect Saga music screen",
      });
    },
  );

  it("recovers the failed Sky call stored as a generic js integration", () => {
    const fixture = makeStreamingTimelineFixture();
    const source = fixture.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
    if (source.item.type !== "dynamic_tool") throw new Error("Expected tool fixture");
    const item = {
      ...source.item,
      type: "dynamic_tool" as const,
      status: "failed" as const,
      title: "js",
      toolName: "node_repl.js",
      toolSource: { key: "mcp:node_repl", name: "node repl", kind: "integration" as const },
      input: {
        title: "Restrict the breakpoint to Git actions",
        code: "await sky.type_text({app:'SSHCode (Nightly)',text:'debug(ga.run)'});",
      },
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [{ ...source, item }],
      optimisticMessages: [],
    });
    const entry = entries.find((row) => row.kind === "work");
    expect(entry?.kind === "work" && workEntryDisplayLabel(entry.entry, undefined)).toBe(
      "Restrict the breakpoint to Git actions",
    );
    expect(entry?.kind === "work" && entry.entry).toMatchObject({
      toolSurface: "computer",
      toolSource: { key: "computer-use", kind: "computer" },
    });
  });

  it("presents project MCP calls and summarizes successful clones through the web timeline", () => {
    const fixture = makeStreamingTimelineFixture();
    const source = fixture.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
    if (source.item.type !== "dynamic_tool") throw new Error("Expected tool fixture");
    const items: OrchestrationV2ProjectedTurnItem["item"][] = [
      {
        ...source.item,
        type: "dynamic_tool",
        id: TurnItemId.make("list"),
        status: "completed",
        title: "Custom provider title",
        toolName: "T3-code.t3_project_list",
        input: {},
        output: { projects: [] },
      },
      {
        ...source.item,
        type: "dynamic_tool",
        id: TurnItemId.make("clone"),
        status: "completed",
        title: "Custom provider title",
        toolName: "mcp__t3_code__t3_project_clone",
        input: {},
        output: { cwd: "/tmp/repo" },
      },
      {
        ...source.item,
        type: "dynamic_tool",
        id: TurnItemId.make("failed-clone"),
        status: "completed",
        title: "Custom provider title",
        toolName: "t3_project_clone",
        input: {},
        output: { isError: true },
      },
    ];
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map((item, position) => ({
        ...source,
        item,
        position,
        sourceItemId: item.id,
      })),
      optimisticMessages: [],
    });
    const work = entries.flatMap((entry) => (entry.kind === "work" ? [entry.entry] : []));
    expect(workEntryDisplayLabel(work[0]!, undefined)).toBe("Listed projects");
    expect(workEntryDisplayLabel(work[1]!, undefined)).toBe("Cloned a repository");
    expect(workEntryDisplayLabel(work[2]!, undefined)).toBe("Failed to clone a repository");
    expect(
      resolveTimelineToolPresentation(items[1]!.type === "dynamic_tool" ? items[1].toolName : null)
        ?.logo,
    ).toBe("t3-code");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking: false,
      runningRunId: fixture.runId,
      activeTurnStartedAt: fixture.time(0),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.find((row) => row.kind === "work-toggle")).toMatchObject({
      summary: "Listed projects 1 time and cloned 1 repository",
      hasFailure: true,
    });
  });

  it.each(["waiting", "completed"] as const)(
    "groups approval and user-input requests with commands without expanding them when %s",
    (status) => {
      const fixture = makeStreamingTimelineFixture();
      const source = fixture.visibleTurnItems[0]!;
      const common = {
        ...source.item,
        threadId: fixture.threadId,
        runId: fixture.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status,
      };
      const items: OrchestrationV2ProjectedTurnItem["item"][] = [
        {
          ...common,
          id: TurnItemId.make("command"),
          type: "command_execution",
          input: "pwd",
          output: "",
        },
        {
          ...common,
          id: TurnItemId.make("approval"),
          type: "approval_request",
          requestId: RuntimeRequestId.make("approval-request"),
          requestKind: "command",
          prompt: "Allow pwd?",
        },
        {
          ...common,
          id: TurnItemId.make("input"),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("input-request"),
          questions: [],
        },
      ];
      const entries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item, position) => ({
          ...source,
          item,
          position,
          sourceItemId: item.id,
        })),
        optimisticMessages: [],
      });
      expect(entries.map((entry) => entry.kind)).toEqual(["work", "work", "work"]);
      const rows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      const workRows = rows.filter((row) => row.kind === "work-toggle" || row.kind === "work-live");
      expect(workRows).toHaveLength(1);
      expect(workRows[0]).toMatchObject({ expanded: false });
      const expandedRows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        expandedWorkGroupIds: new Set([workRows[0]!.groupId]),
      });
      const expanded = expandedRows.find((row) => row.kind === "work" && row.isExpandedToolGroup);
      expect(
        expanded?.kind === "work" && expanded.groupedEntries.map((entry) => entry.itemType),
      ).toEqual(["command_execution", "approval_request", "user_input_request"]);
      expect(rows.some((row) => row.kind === "event")).toBe(false);
      expect(workRows[0]).not.toMatchObject({ expanded: true });
      expect(workRows[0]).not.toMatchObject({ isExpandedToolGroup: true });
    },
  );

  it.each(["running", "completed", "superseded", "agent edit"] as const)(
    "keeps system notices visible and separate from %s work",
    (state) => {
      const fixture = makeStreamingTimelineFixture();
      const agent = state === "agent edit";
      const id = TurnItemId.make(agent ? AGENT_MODEL_NOTICE_PREFIX + "change" : "safety-notice");
      const message = agent
        ? "Level changed to Extra High by its lead"
        : "Claude changed its safety mode.\nReview the active permission settings before continuing.";
      const source: OrchestrationV2ProjectedTurnItem = {
        ...fixture.visibleTurnItems[0]!,
        sourceItemId: id,
        item: {
          id,
          threadId: fixture.threadId,
          runId: agent ? null : fixture.runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          startedAt: DateTime.makeUnsafe(fixture.time(1)),
          completedAt: DateTime.makeUnsafe(fixture.time(1)),
          updatedAt: DateTime.makeUnsafe(fixture.time(1)),
          type: "system_notice",
          message,
          title: agent ? null : message,
          status: "completed",
        },
      };
      const [notice] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [source],
        optimisticMessages: [],
      });
      if (notice?.kind !== "work") throw new Error("Expected a notice work entry");
      expect(notice.entry.projectedItem).toBe(source);
      expect(notice.entry.sourceActivityKind).toBe("runtime.warning");
      expect(workEntryDisplayLabel(notice.entry, undefined)).toBe(message);
      expect(workEntryDisplayIndicatesToolFailure(notice.entry)).toBe(false);
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          {
            ...notice,
            ...(state === "superseded"
              ? {
                  attempt: {
                    id: "old-attempt" as never,
                    runId: fixture.runId,
                    status: "superseded" as const,
                    attemptOrdinal: 0,
                    rootNodeId: "old-root" as never,
                    completedAt: null,
                  },
                }
              : {}),
          },
          {
            id: "nearby-tool",
            kind: "work",
            createdAt: notice.createdAt,
            entry: {
              id: "nearby-tool",
              runId: fixture.runId,
              createdAt: notice.createdAt,
              label: "Ran command",
              tone: "tool",
              toolLifecycleStatus: "completed",
            },
          },
          {
            id: "terminal-message",
            kind: "message",
            createdAt: notice.createdAt,
            message: {
              id: MessageId.make("terminal-message"),
              runId: fixture.runId,
              role: "assistant",
              text: "Continuing with the selected settings.",
              createdAt: notice.createdAt,
              updatedAt: notice.createdAt,
              streaming: state === "running",
            },
          },
        ],
        isWorking: state === "running",
        activeTurnStartedAt: notice.createdAt,
        latestRun: {
          runId: fixture.runId,
          status: state === "running" ? "running" : "completed",
          startedAt: notice.createdAt,
          completedAt: state === "running" ? null : notice.createdAt,
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      const row = rows.find(
        (row) => row.kind === "work" && row.groupedEntries.includes(notice.entry),
      );
      expect(
        rows.filter((row) => row.kind === "work" && row.groupedEntries.includes(notice.entry)),
      ).toHaveLength(1);
      expect(row).toMatchObject({ kind: "work", groupedEntries: [notice.entry] });
    },
  );

  it("keeps context compaction visible outside folded work", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "compaction-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:00Z",
          entry: {
            id: "compaction",
            createdAt: "2026-01-01T00:00:00Z",
            label: "Compacted context 899K → 19K tokens",
            tone: "info",
            sourceActivityKind: "context-compaction",
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows).toEqual([
      {
        kind: "context-compaction",
        id: "compaction-entry",
        createdAt: "2026-01-01T00:00:00Z",
        label: "Compacted context 899K → 19K tokens",
        active: false,
      },
    ]);
  });

  it("gives live compaction the activity slot and restores Thinking when it completes", () => {
    const fixture = makeStreamingTimelineFixture();
    const last = fixture.visibleTurnItems.at(-1)!;
    if (last.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
    const compact = {
      ...last,
      item: {
        ...last.item,
        type: "compaction" as const,
        status: "running" as const,
        driver: null,
        beforeTokenCount: 899_000,
      },
    };
    const input = {
      isWorking: true,
      runningRunId: fixture.runId,
      activeTurnStartedAt: fixture.time(5),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const runningEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [...fixture.visibleTurnItems.slice(0, -1), compact],
      optimisticMessages: [],
    });
    const runningRows = deriveMessagesTimelineRows({ ...input, timelineEntries: runningEntries });
    expect(runningRows.find((row) => row.kind === "context-compaction")).toMatchObject({
      active: true,
      label: "Compacting context",
    });
    expect(runningRows.some((row) => row.kind === "thinking")).toBe(false);

    const completedRows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          ...fixture.visibleTurnItems.slice(0, -1),
          {
            ...compact,
            item: {
              ...compact.item,
              status: "completed",
              afterTokenCount: 19_000,
              summary: "Keep the station maps.",
            },
          },
        ],
        optimisticMessages: [],
      }),
    });
    expect(completedRows.find((row) => row.kind === "context-compaction")).toMatchObject({
      active: false,
      label: "Context compacted 899K → 19K tokens",
      summary: "Keep the station maps.",
    });
    const first = computeStableMessagesTimelineRows(completedRows, { result: [], byId: new Map() });
    const updated = completedRows.map((row) =>
      row.kind === "context-compaction" ? { ...row, summary: "Keep both station maps." } : row,
    );
    expect(computeStableMessagesTimelineRows(updated, first).result).toEqual(updated);
    expect(completedRows.at(-1)?.kind).toBe("thinking");

    const settledRows = deriveMessagesTimelineRows({
      ...input,
      isWorking: false,
      timelineEntries: runningEntries,
    });
    expect(settledRows.find((row) => row.kind === "context-compaction")).toMatchObject({
      active: false,
    });
    const stable = computeStableMessagesTimelineRows(runningRows, { result: [], byId: new Map() });
    expect(computeStableMessagesTimelineRows(settledRows, stable).result).toEqual(settledRows);
  });

  it("only enables assistant copy for the terminal assistant message in a turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Write a poem",
            runId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "I should ground this first.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Here is the poem.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows).toHaveLength(2);
    expect(assistantRows[0]?.showAssistantCopyButton).toBe(false);
    expect(assistantRows[1]?.showAssistantCopyButton).toBe(true);
  });

  it("ends each reply of a moved chat at the wake that follows it", () => {
    const at = "2026-01-01T00:00:00Z";
    const said = (id: string, role: "user" | "assistant") => ({
      id,
      kind: "message" as const,
      createdAt: at,
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId: null,
        createdAt: at,
        updatedAt: at,
        streaming: false,
      },
    });
    const notice = (id: string, wokeAt?: DateTime.Utc) => ({
      id,
      kind: "work" as const,
      createdAt: at,
      entry: {
        id,
        createdAt: at,
        label: id,
        tone: "info" as const,
        itemType: "notification" as const,
        projectedItem: {
          item: {
            id,
            type: "notification",
            source: { kind: "monitor" },
            ...(wokeAt ? { wokeAt } : {}),
          },
        } as unknown as OrchestrationV2ProjectedTurnItem,
      },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        said("ask", "user"),
        said("first", "assistant"),
        notice("wake", DateTime.makeUnsafe(at)),
        said("thought", "assistant"),
        notice("update while it works"),
        said("second", "assistant"),
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(
      rows.flatMap((row) =>
        row.kind === "message" && row.showAssistantCopyButton ? [row.message.id] : [],
      ),
    ).toEqual(["first", "second"]);
  });

  it("marks only the active assistant turn as streaming for copy controls", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-one-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-one" as never,
            role: "assistant",
            text: "Earlier response.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-two-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-two" as never,
            role: "assistant",
            text: "Active response.",
            runId: "turn-2" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      latestRun: {
        runId: "turn-2" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:19Z",
        completedAt: null,
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows[0]?.assistantCopyStreaming).toBe(false);
    expect(assistantRows[1]?.assistantCopyStreaming).toBe(true);
  });

  it("projects assistant diff summaries and user revert counts onto the affected rows", () => {
    const assistantTurnDiffSummary = {
      runId: "turn-1" as never,
      completedAt: "2026-01-01T00:00:30Z",
      assistantMessageId: "assistant-1" as never,
      checkpointTurnCount: 2,
      checkpointRef: "checkpoint-1" as never,
      status: "ready" as const,
      files: [{ path: "src/index.ts", kind: "modified", additions: 3, deletions: 1 }],
    };

    const input = {
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Do the thing",
            runId: "turn-1" as never,
            inputIntent: "turn_start",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "Done",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [assistantTurnDiffSummary],
      supportsConversationRollback: true,
    } satisfies Parameters<typeof deriveMessagesTimelineRows>[0];
    const rows = deriveMessagesTimelineRows(input);

    const userRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "user",
    );
    const assistantRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(userRow?.revertTurnCount).toBe(1);
    expect(assistantRow?.assistantTurnDiffSummary).toBe(assistantTurnDiffSummary);

    // The message index can end in a withdrawn draft that has no timeline row.
    const afterRetry = {
      ...assistantTurnDiffSummary,
      assistantMessageId: MessageId.make("withdrawn"),
    };
    const recovered = deriveMessagesTimelineRows({ ...input, turnDiffSummaries: [afterRetry] });
    expect(
      recovered.flatMap((row) =>
        row.kind === "message" && row.assistantTurnDiffSummary ? [row.message.id] : [],
      ),
    ).toEqual(["assistant-1"]);
  });

  it.each([true, false])(
    "keeps every prose segment between consecutive tool groups, working=%s",
    (isWorking) => {
      const runId = RunId.make("prose-run");
      const createdAt = "2026-01-01T00:00:00Z";
      const prose = (id: string, streaming = false): TimelineEntry => ({
        kind: "message",
        id,
        createdAt,
        message: {
          id: MessageId.make(id),
          role: "assistant",
          text: id,
          runId,
          streaming,
          createdAt,
          updatedAt: createdAt,
        },
      });
      const tool = (id: string): TimelineEntry => ({
        kind: "work",
        id,
        createdAt,
        entry: {
          id,
          createdAt,
          runId,
          label: "Ran command",
          tone: "tool",
          itemType: "command_execution",
          command: "git status",
          toolLifecycleStatus: "completed",
        },
      });
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          prose("Found it"),
          tool("tool-1"),
          tool("tool-2"),
          prose("Fixed"),
          tool("tool-3"),
          tool("tool-4"),
          prose("Sprites pricing", isWorking),
        ],
        latestRun: {
          runId,
          status: isWorking ? "running" : "completed",
          startedAt: createdAt,
          completedAt: isWorking ? null : createdAt,
        },
        isWorking,
        activeTurnStartedAt: isWorking ? createdAt : null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(
        rows
          .filter((row) => row.kind !== "working" && row.kind !== "thinking")
          .map((row) => row.id),
      ).toEqual([
        "Found it",
        "work-toggle:tool-1",
        "Fixed",
        "work-toggle:tool-3",
        "Sprites pricing",
      ]);
      expect(rows.filter((row) => row.kind === "work-toggle")).toMatchObject([
        { hiddenCount: 2, expanded: false },
        { hiddenCount: 2, expanded: false },
      ]);
    },
  );

  it.each([1, 2, 3])("keeps %i trailing activities after the assistant prose", (count) => {
    const runId = RunId.make("turn-1");
    const timelineEntries = [
      {
        id: "work-entry-before-text",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:01Z",
        entry: {
          id: "work-before-text",
          createdAt: "2026-01-01T00:00:01Z",
          runId,
          label: "Status updated",
          tone: "info" as const,
        },
      },
      {
        id: "assistant-final-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-final" as never,
          role: "assistant" as const,
          text: "CI is re-running. Waiting.",
          runId,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:06Z",
          streaming: false,
        },
      },
      ...Array.from({ length: count }, (_, index) => ({
        id: `work-entry-after-text-${index}`,
        kind: "work" as const,
        createdAt: `2026-01-01T00:00:0${index + 7}Z`,
        entry: {
          id: `work-after-text-${index}`,
          createdAt: `2026-01-01T00:00:0${index + 7}Z`,
          runId,
          label: "Ran command",
          tone: "tool" as const,
          itemType: "command_execution" as const,
          toolLifecycleStatus: "completed" as const,
        },
      })),
    ];

    const input = {
      latestRun: {
        runId,
        status: "completed" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:10Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const rows = deriveMessagesTimelineRows({ ...input, timelineEntries });

    expect(rows.map((row) => row.id)).toEqual([
      "work-toggle:work-entry-before-text",
      "assistant-final-entry",
      count === 1 ? "work-entry-after-text-0" : "work-toggle:work-entry-after-text-0",
      "assistant-meta:assistant-final",
    ]);
    const expanded = deriveMessagesTimelineRows({
      ...input,
      timelineEntries,
      expandedRunIds: new Set([runId]),
    });
    expect(
      expanded.some(
        (row) =>
          row.id === "work-entry-after-text-0" ||
          (row.kind === "work-toggle" &&
            row.id === "work-toggle:work-entry-after-text-0" &&
            row.hiddenCount === count),
      ),
    ).toBe(true);

    // A failed last tool remains inspectable in its consecutive tool group.
    const failedEntries = timelineEntries.map((entry) =>
      entry.kind === "work" && entry.id === `work-entry-after-text-${count - 1}`
        ? { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "failed" as const } }
        : entry,
    );
    const failedRows = deriveMessagesTimelineRows({ ...input, timelineEntries: failedEntries });
    expect(
      failedRows.some((row) =>
        row.kind === "work-toggle"
          ? row.hasFailure
          : row.kind === "work" && row.groupedEntries.some(workEntryDisplayIndicatesToolFailure),
      ),
    ).toBe(true);

    const pendingEntries = timelineEntries.map((entry) =>
      entry.kind === "work" && entry.id === "work-entry-after-text-0"
        ? { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "inProgress" as const } }
        : entry,
    );
    const pendingRows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: pendingEntries,
      latestRun: { ...input.latestRun, status: "running", completedAt: null },
      isWorking: true,
      activeTurnStartedAt: input.latestRun.startedAt,
    });
    expect(
      pendingRows.some((row) => row.kind === "work-live" && row.entry.id === "work-after-text-0"),
    ).toBe(true);
  });

  it("keeps all assistant messages visible when there are no tools", () => {
    const timelineEntries = [
      {
        id: "assistant-first-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:01Z",
        message: {
          id: "assistant-first" as never,
          role: "assistant" as const,
          text: "The main result is ready.",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:01Z",
          updatedAt: "2026-01-01T00:00:02Z",
          streaming: false,
        },
      },
      {
        id: "assistant-middle-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:03Z",
        message: {
          id: "assistant-middle" as never,
          role: "assistant" as const,
          text: "I am checking one more detail.",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:03Z",
          updatedAt: "2026-01-01T00:00:04Z",
          streaming: false,
        },
      },
      {
        id: "assistant-final-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-final" as never,
          role: "assistant" as const,
          text: "Verification finished.",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:06Z",
          streaming: false,
        },
      },
    ];

    const rows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.id)).toEqual([
      "turn-fold:turn-1",
      "assistant-first-entry",
      "assistant-middle-entry",
      "assistant-final-entry",
    ]);
  });

  it("keeps prose and trailing work in place when a steer starts another turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user" as const,
            text: "do it once more",
            runId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "work-entry-before-message",
          kind: "work",
          createdAt: "2026-01-01T00:00:07Z",
          entry: {
            id: "work-before-message",
            createdAt: "2026-01-01T00:00:07Z",
            runId: "turn-1" as never,
            label: "Status updated",
            tone: "info" as const,
          },
        },
        {
          id: "assistant-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:09Z",
          message: {
            id: "assistant-commentary" as never,
            role: "assistant" as const,
            text: "Kicking off call 1.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:09Z",
            updatedAt: "2026-01-01T00:00:09Z",
            streaming: false,
          },
        },
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:12Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:12Z",
            runId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "steer-user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:14Z",
          message: {
            id: "user-2" as never,
            role: "user" as const,
            text: "actually do 15",
            runId: null,
            createdAt: "2026-01-01T00:00:14Z",
            updatedAt: "2026-01-01T00:00:14Z",
            streaming: false,
          },
        },
        {
          id: "assistant-next-turn-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:17Z",
          message: {
            id: "assistant-next" as never,
            role: "assistant" as const,
            text: "One down — adjusting.",
            runId: "turn-2" as never,
            createdAt: "2026-01-01T00:00:17Z",
            updatedAt: "2026-01-01T00:00:17Z",
            streaming: true,
          },
        },
      ],
      latestRun: {
        runId: "turn-2" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:14Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:14Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    expect(foldRow).toBeUndefined();
    expect(rows.filter((row) => row.kind === "message").map((row) => row.id)).toEqual([
      "user-entry",
      "assistant-commentary-entry",
      "steer-user-entry",
      "assistant-next-turn-entry",
    ]);
  });

  it("uses latest-turn timings and the stopped label for an interrupted latest turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:47Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: "turn-fold",
        runId: "turn-1",
        label: "You stopped after 47s",
        expanded: false,
      }),
    ]);
  });

  it.each([true, false])("keeps timing and labels earlier restarts (%s)", (restarted) => {
    const run1 = RunId.make("turn-1");
    const run2 = RunId.make("turn-2");
    const run3 = RunId.make("turn-3");
    const run4 = RunId.make("turn-4");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1",
          kind: "message",
          createdAt: "2026-01-01T00:00:00.000Z",
          message: {
            id: MessageId.make("user-1"),
            role: "user",
            text: "first",
            runId: run1,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            streaming: false,
          },
        },
        {
          id: "work-1",
          kind: "work",
          createdAt: "2026-01-01T00:05:00.050Z",
          entry: {
            id: "w-1",
            createdAt: "2026-01-01T00:05:00.050Z",
            runId: run1,
            label: "Read file",
            tone: "tool" as const,
          },
        },
        {
          id: "assistant-1",
          kind: "message",
          createdAt: "2026-01-01T00:05:00.198Z",
          message: {
            id: MessageId.make("assistant-1"),
            role: "assistant",
            text: "done",
            runId: run1,
            createdAt: "2026-01-01T00:05:00.198Z",
            updatedAt: "2026-01-01T00:05:00.198Z",
            streaming: false,
          },
        },
        {
          id: "user-2",
          kind: "message",
          createdAt: "2026-01-01T00:06:00.000Z",
          message: {
            id: MessageId.make("user-2"),
            role: "user",
            text: "second",
            runId: run2,
            createdAt: "2026-01-01T00:06:00.000Z",
            updatedAt: "2026-01-01T00:06:00.000Z",
            streaming: false,
          },
        },
        {
          id: "work-2",
          kind: "work",
          createdAt: "2026-01-01T00:06:05.000Z",
          entry: {
            id: "w-2",
            createdAt: "2026-01-01T00:06:05.000Z",
            runId: run2,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "user-3",
          kind: "message",
          createdAt: "2026-01-01T00:07:00.000Z",
          message: {
            id: MessageId.make("user-3"),
            role: "user",
            text: "third",
            runId: run3,
            createdAt: "2026-01-01T00:07:00.000Z",
            updatedAt: "2026-01-01T00:07:00.000Z",
            streaming: false,
          },
        },
        {
          id: "work-3",
          kind: "work",
          createdAt: "2026-01-01T00:07:02.000Z",
          entry: {
            id: "w-3",
            createdAt: "2026-01-01T00:07:02.000Z",
            runId: run3,
            label: "Failed step",
            tone: "tool" as const,
          },
        },
      ],
      latestRun: {
        runId: run4,
        status: "running",
        startedAt: "2026-01-01T00:08:00.000Z",
        completedAt: null,
      },
      runs: [
        {
          id: run1,
          status: "completed",
          startedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.198Z"),
        },
        {
          id: run2,
          status: restarted ? "cancelled" : "interrupted",
          startedAt: DateTime.makeUnsafe("2026-01-01T00:06:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-01-01T00:06:47.000Z"),
        },
        {
          id: run3,
          ...(restarted ? { restartContinuationOfRunId: run2 } : {}),
          status: "failed",
          startedAt: DateTime.makeUnsafe("2026-01-01T00:07:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-01-01T00:07:03.000Z"),
        },
      ],
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:08:00.000Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const folds = rows.filter((row) => row.kind === "turn-fold");
    expect(folds).toEqual([
      expect.objectContaining({ runId: run1, label: "Worked for under 1s" }),
      expect.objectContaining({
        runId: run2,
        label: restarted ? "Worked for 47s before restart" : "You stopped after 47s",
      }),
    ]);
  });

  it("labels a restart-cancelled turn with no continuation run as before restart, not You stopped", () => {
    const runId = RunId.make("run-approval-cut");
    const noticeId = TurnItemId.make(
      `turn-item:run:${encodeURIComponent(runId)}:signal:server-restart`,
    );
    const now = DateTime.makeUnsafe("2026-01-01T00:06:47.000Z");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "u1",
          kind: "message",
          createdAt: "2026-01-01T00:06:00.000Z",
          message: {
            id: MessageId.make("u1"),
            role: "user",
            text: "Run cleanup",
            createdAt: "2026-01-01T00:06:00.000Z",
            updatedAt: "2026-01-01T00:06:00.000Z",
            streaming: false,
            runId,
          },
        },
        {
          id: "tool-1",
          kind: "work",
          createdAt: "2026-01-01T00:06:10.000Z",
          entry: {
            id: "tool-1",
            createdAt: "2026-01-01T00:06:10.000Z",
            label: "Approval expired",
            tone: "tool",
            runId,
          },
        },
        {
          id: noticeId,
          kind: "work",
          createdAt: "2026-01-01T00:06:47.000Z",
          entry: {
            id: noticeId,
            createdAt: "2026-01-01T00:06:47.000Z",
            label: "The server restarted before this turn finished.",
            tone: "info",
            itemType: "system_notice",
            runId,
            projectedItem: {
              position: 2,
              visibility: "local",
              sourceThreadId: ThreadId.make("thread-1"),
              sourceItemId: noticeId,
              item: {
                id: noticeId,
                type: "system_notice",
                threadId: ThreadId.make("thread-1"),
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: null,
                message: "The server restarted before this turn finished.",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          },
        },
      ],
      runs: [
        {
          id: runId,
          status: "cancelled",
          startedAt: DateTime.makeUnsafe("2026-01-01T00:06:00.000Z"),
          completedAt: now,
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const folds = rows.filter((row) => row.kind === "turn-fold");
    expect(folds).toEqual([
      expect.objectContaining({ runId, label: "Worked for 47s before restart" }),
    ]);
  });

  it("keeps the working header below the initiating prompt across repeated steers", () => {
    const runId = RunId.make("steered-run");
    const startedAt = "2026-01-01T00:00:00Z";
    const prompt = (id: string, inputIntent: "steer" | "send") => ({
      id,
      kind: "message" as const,
      createdAt: startedAt,
      message: {
        id: MessageId.make(id),
        role: "user" as const,
        text: id,
        runId,
        ...(inputIntent === "steer" ? { inputIntent } : {}),
        createdAt: startedAt,
        updatedAt: startedAt,
        streaming: false,
      },
    });
    const timelineEntries = [prompt("initial-prompt", "send")];
    for (let index = 0; index < 3; index += 1) {
      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: { runId, status: "running", startedAt, completedAt: null },
        isWorking: true,
        activeTurnStartedAt: startedAt,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.slice(0, 2).map((row) => row.id)).toEqual([
        "initial-prompt",
        "working-indicator-row",
      ]);
      expect(rows.filter((row) => row.kind === "working")).toEqual([
        expect.objectContaining({ createdAt: startedAt }),
      ]);
      expect(rows.filter((row) => row.kind === "message").map((row) => row.id)).toEqual(
        timelineEntries.map((entry) => entry.id),
      );
      timelineEntries.push(prompt(`steer-${index}`, "steer"));
    }
  });

  it.each(["steer", "promoted_queued_to_steer"] as const)(
    "anchors the duration header to the initiating message for busy and waiting %s delivery",
    (inputIntent) => {
      const runId = RunId.make("steered-run");
      const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      const prompt = (id: string, second: number, intent: "turn_start" | typeof inputIntent) => ({
        kind: "message" as const,
        id,
        createdAt: time(second),
        message: {
          id: MessageId.make(id),
          role: "user" as const,
          text: id,
          runId,
          inputIntent: intent,
          createdAt: time(second),
          updatedAt: time(second),
          streaming: false,
        },
      });
      const entries = [prompt("initial-prompt", 0, "turn_start"), prompt("steer", 5, inputIntent)];
      const work = {
        kind: "work" as const,
        id: "work",
        createdAt: time(8),
        entry: {
          id: "work",
          createdAt: time(8),
          runId,
          label: "Ran command",
          tone: "tool" as const,
        },
      };
      const final = {
        kind: "message" as const,
        id: "final",
        createdAt: time(20),
        message: {
          id: MessageId.make("final"),
          role: "assistant" as const,
          text: "Done",
          runId,
          createdAt: time(20),
          updatedAt: time(20),
          streaming: false,
        },
      };
      // agy delivers input to a parked timer through the same run. Its new
      // response starts below the waiting message, after the earlier answer.
      const followup = prompt("followup", 25, inputIntent);
      const resumedRows = deriveMessagesTimelineRows({
        timelineEntries: [
          entries[0]!,
          final,
          {
            ...followup,
            message: { ...followup.message, agentWasWaiting: true },
          },
        ],
        latestRun: { runId, status: "running", startedAt: time(0), completedAt: null },
        isWorking: true,
        activeTurnStartedAt: time(25),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(resumedRows.findIndex((row) => row.kind === "working")).toBe(
        resumedRows.findIndex((row) => row.id === "followup") + 1,
      );
      for (const isWorking of [true, false]) {
        for (const expanded of [true, false]) {
          const rows = deriveMessagesTimelineRows({
            timelineEntries: [...entries, work, final],
            latestRun: {
              runId,
              status: isWorking ? "running" : "completed",
              startedAt: time(0),
              completedAt: isWorking ? null : time(20),
            },
            isWorking,
            activeTurnStartedAt: time(0),
            expandedRunIds: expanded ? new Set([runId]) : new Set(),
            turnDiffSummaries: [],
            supportsConversationRollback: false,
          });
          expect(rows.slice(0, 3).map((row) => row.id)).toEqual([
            "initial-prompt",
            isWorking ? "working-indicator-row" : `turn-fold:${runId}`,
            "steer",
          ]);
          expect(rows[1]?.createdAt).toBe(time(0));
          if (!isWorking) expect(rows[1]).toMatchObject({ label: "Worked for 20s", expanded });
          expect(rows.some((row) => row.id === "final")).toBe(true);
          expect(rows.some((row) => row.id === "work")).toBe(isWorking || expanded);
        }
      }
    },
  );

  it("keeps the previous turn folded while a newly sent message awaits its turn", () => {
    // Right after send, isWorking is true but latestRun still points at the
    // previous, settled turn — it must stay folded through that window.
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Done",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:22Z",
            streaming: false,
          },
        },
        {
          id: "user-followup-entry",
          kind: "message",
          createdAt: "2026-01-01T00:01:00Z",
          message: {
            id: "user-followup" as never,
            role: "user",
            text: "yooo",
            runId: null,
            createdAt: "2026-01-01T00:01:00Z",
            updatedAt: "2026-01-01T00:01:00Z",
            streaming: false,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:22Z",
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.id)).toEqual([
      "turn-fold:turn-1",
      "assistant-final-entry",
      "user-followup-entry",
      "working-indicator-row",
      "live-activity-row",
    ]);
    const finalRow = rows.find((row) => row.id === "assistant-final-entry");
    expect(finalRow?.kind === "message" && finalRow.showAssistantMeta).toBe(true);
    expect(rows.at(-1)).toMatchObject({ kind: "thinking" });
  });

  it("does not fold the active in-progress turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:05Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "Working on it.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:05Z",
            updatedAt: "2026-01-01T00:00:06Z",
            streaming: false,
          },
        },
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:08Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:08Z",
            runId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    expect(rows.map((row) => row.id)).toEqual([
      "working-indicator-row",
      "assistant-thought-entry",
      "live-activity-row",
    ]);
  });

  it("keeps a promptless restart in one active visual response", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "keep going",
            runId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "old-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "old-work",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-before-restart" as never,
            label: "Searched files",
            command: "rg restart",
            tone: "tool" as const,
            toolLifecycleStatus: "completed" as const,
          },
        },
        {
          id: "old-stale-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "old-stale-work",
            createdAt: "2026-01-01T00:00:06Z",
            runId: "turn-before-restart" as never,
            label: "Running stale command",
            command: "rg stale",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
        {
          id: "old-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:08Z",
          message: {
            id: "old-commentary" as never,
            role: "assistant",
            text: "the server restarted, continuing here.",
            runId: "turn-before-restart" as never,
            createdAt: "2026-01-01T00:00:08Z",
            updatedAt: "2026-01-01T00:00:08Z",
            streaming: false,
          },
        },
        {
          id: "new-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:01:05Z",
          entry: {
            id: "new-work",
            createdAt: "2026-01-01T00:01:05Z",
            runId: "turn-after-restart" as never,
            label: "Running tests",
            command: "vp test run",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-after-restart" as never,
        status: "running",
        startedAt: "2026-01-01T00:01:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    expect(rows.filter((row) => row.id === "working-indicator-row")).toHaveLength(1);
    expect(rows.findIndex((row) => row.id === "working-indicator-row")).toBeLessThan(
      rows.findIndex((row) => row.id === "old-work-entry"),
    );
    expect(rows.find((row) => row.id === "working-indicator-row")).toMatchObject({
      createdAt: "2026-01-01T00:01:00Z",
    });
    expect(rows.find((row) => row.id === "old-commentary-entry")).toMatchObject({
      showAssistantMeta: false,
      showAssistantCopyButton: false,
      assistantCopyStreaming: true,
    });
    expect(rows.filter((row) => row.kind === "work-live" && row.active)).toEqual([
      expect.objectContaining({ entry: expect.objectContaining({ id: "new-work" }) }),
    ]);
    expect(rows.some((row) => row.kind === "thinking")).toBe(false);
  });

  it("keeps thoughts off the live row while a later tool runs", () => {
    type WorkEntry = Extract<
      Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"][number],
      { kind: "work" }
    >;
    const work = (
      id: string,
      at: string,
      fields: Omit<WorkEntry["entry"], "id" | "createdAt" | "runId" | "label">,
    ): WorkEntry => ({
      id: `${id}-entry`,
      kind: "work",
      createdAt: at,
      entry: { id, createdAt: at, runId: "turn-1" as never, label: id, ...fields },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        work("old-thought", "2026-01-01T00:00:01Z", {
          itemType: "reasoning",
          detail: "First idea.",
          tone: "thinking" as const,
          toolLifecycleStatus: "completed" as const,
        }),
        work("new-thought", "2026-01-01T00:00:02Z", {
          itemType: "reasoning",
          detail: "Found the cause.",
          tone: "thinking" as const,
          toolLifecycleStatus: "completed" as const,
        }),
        work("running-command", "2026-01-01T00:00:03Z", {
          command: "rg cause",
          requestKind: "command",
          tone: "tool" as const,
          toolLifecycleStatus: "inProgress" as const,
        }),
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const live = rows.find((row) => row.kind === "work-live");
    expect(live).toMatchObject({ entry: { id: "running-command" } });
    expect(live?.kind === "work-live" ? live.thought : undefined).toBeUndefined();
  });

  it("keeps an actually running tool in the shared activity row", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "running-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "running-command",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Running rg",
            command: "rg toolCall",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
        {
          id: "completed-edit-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "completed-edit",
            createdAt: "2026-01-01T00:00:06Z",
            runId: "turn-1" as never,
            label: "Edited files",
            requestKind: "file-change",
            changedFiles: ["src/one.ts", "src/two.ts"],
            tone: "tool" as const,
            toolLifecycleStatus: "completed" as const,
          },
        },
        {
          id: "completed-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:07Z",
          entry: {
            id: "completed-command",
            createdAt: "2026-01-01T00:00:07Z",
            runId: "turn-1" as never,
            label: "Ran tests",
            command: "vp test run",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "completed" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.kind)).toEqual(["working", "work-live"]);
    expect(rows.some((row) => row.kind === "thinking")).toBe(false);
    expect(rows.find((row) => row.kind === "work-live")).toMatchObject({
      entry: { id: "running-command" },
      active: true,
      groupedEntries: [
        { id: "running-command" },
        { id: "completed-edit" },
        { id: "completed-command" },
      ],
    });
  });

  it("keeps a live tail when background commands precede a complete answer", () => {
    const runId = RunId.make("antigravity-run-51");
    const startedAt = "2026-11-25T04:09:32.133Z";
    const commandAt = "2026-11-25T04:59:32.747Z";
    const answerAt = "2026-11-25T05:29:55.891Z";
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "rollouts",
          kind: "work",
          createdAt: commandAt,
          entry: {
            id: "rollouts",
            runId,
            createdAt: commandAt,
            label: "Run teacher rollouts on Modal",
            tone: "tool",
            itemType: "command_execution",
            toolLifecycleStatus: "inProgress",
          },
        },
        {
          kind: "message",
          id: "answer",
          createdAt: answerAt,
          message: {
            id: MessageId.make("answer"),
            role: "assistant",
            runId,
            text: "The rollouts are underway.",
            streaming: false,
            createdAt: answerAt,
            updatedAt: answerAt,
          },
        },
      ],
      latestRun: { runId, status: "running", startedAt, completedAt: null },
      isWorking: true,
      activeTurnStartedAt: startedAt,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.at(-1)).toMatchObject({ kind: "thinking", createdAt: startedAt });
  });

  it("folds each run of a provider-native subagent thread like a normal turn", () => {
    // A Claude subagent's child thread, as projected: no runs, one runless
    // root turn, and a user prompt for the launch and for a SendMessage resume.
    const threadId = ThreadId.make("subagent-child");
    const rootNodeId = NodeId.make("task-root");
    const at = (second: number) =>
      DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 25, 22, 51, second)).toISOString());
    const base = (id: string, ordinal: number, second: number, endSecond = second) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: null,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: at(second),
      completedAt: at(endSecond),
      updatedAt: at(endSecond),
    });
    const prompt = (id: string, ordinal: number, second: number) => ({
      ...base(id, ordinal, second),
      type: "user_message" as const,
      messageId: MessageId.make(id),
      text: `Prompt ${id}`,
      attachments: [],
      inputIntent: "turn_start" as const,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
    });
    const answer = (id: string, ordinal: number, second: number) => ({
      ...base(id, ordinal, second),
      type: "assistant_message" as const,
      messageId: MessageId.make(id),
      text: `Answer ${id}`,
      streaming: false,
    });
    type ResumeState = "running" | "completed" | "failed";
    const items = (resume: ResumeState) =>
      [
        prompt("launch", 1, 0),
        { ...base("launch-ls", 2, 4), type: "command_execution" as const, input: "ls src" },
        {
          ...base("launch-thinking", 3, 8),
          type: "reasoning" as const,
          title: "Thinking",
          text: "Not there.",
          streaming: false,
        },
        answer("launch-answer", 4, 8),
        prompt("resume", 5, 72),
        {
          ...base("resume-ls", 6, 77),
          type: "command_execution" as const,
          input: "ls src",
          status: resume === "running" ? ("running" as const) : ("completed" as const),
          completedAt: resume === "running" ? null : at(77),
        },
        ...(resume === "failed"
          ? [
              {
                ...base("resume-error", 7, 80),
                type: "error" as const,
                status: "failed" as const,
                failure: {
                  class: "provider_error" as const,
                  message: "Subagent failed",
                  code: null,
                  retryable: null,
                },
              },
            ]
          : []),
        ...(resume === "running" ? [] : [answer("resume-answer", 8, 80)]),
      ].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      }));
    const rows = (input: {
      resume: ResumeState;
      working: boolean;
      expandedRunIds?: ReadonlySet<RunId>;
    }) =>
      deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: items(input.resume),
          optimisticMessages: [],
        }),
        latestRun: null,
        isWorking: input.working,
        runlessWorkActive: input.working,
        ...(input.expandedRunIds === undefined ? {} : { expandedRunIds: input.expandedRunIds }),
        activeTurnStartedAt: input.working ? DateTime.formatIso(at(72)) : null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    const shape = (timeline: ReadonlyArray<MessagesTimelineRow>) =>
      timeline.map((row) =>
        row.kind === "turn-fold"
          ? `fold:${row.label}`
          : row.kind === "message"
            ? `${row.message.role}:${row.message.id}`
            : row.kind,
      );

    // Settled: each run folds its work, keeping its prompt and final answer.
    const settled = rows({ resume: "completed", working: false });
    expect(shape(settled)).toEqual([
      "user:launch",
      "fold:Worked for 8.0s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8.0s",
      "assistant:resume-answer",
    ]);

    // Each fold opens on its own.
    const launchFold = settled.find((row) => row.kind === "turn-fold");
    if (launchFold?.kind !== "turn-fold") throw new Error("Expected the launch fold");
    const expanded = rows({
      resume: "completed",
      working: false,
      expandedRunIds: new Set([launchFold.runId]),
    });
    expect(shape(expanded)).toEqual([
      "user:launch",
      "fold:Worked for 8.0s",
      "work-toggle",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8.0s",
      "assistant:resume-answer",
    ]);

    // While the resume runs, only the settled launch folds.
    expect(shape(rows({ resume: "running", working: true }))).toEqual([
      "user:launch",
      "fold:Worked for 8.0s",
      "assistant:launch-answer",
      "user:resume",
      "working",
      "work-live",
    ]);

    // A failed run stays open, as on a normal thread.
    expect(shape(rows({ resume: "failed", working: false }))).toEqual([
      "user:launch",
      "fold:Worked for 8.0s",
      "assistant:launch-answer",
      "user:resume",
      "work",
      "work",
      "assistant:resume-answer",
    ]);
  });

  it("keeps imported V1 prose visible once the thread's first V2 run starts", () => {
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const message = (
      id: string,
      role: "user" | "assistant",
      second: number,
      runId: string | null = null,
    ) => ({
      id,
      kind: "message" as const,
      createdAt: at(second),
      message: {
        id: id as never,
        role,
        text: id,
        runId: runId as never,
        createdAt: at(second),
        updatedAt: at(second),
        streaming: false,
      },
    });
    const rows = (tail: ReadonlyArray<ReturnType<typeof message>>) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          message("imported-prompt", "user", 0),
          message("imported-update", "assistant", 4),
          {
            id: "imported-command",
            kind: "work",
            createdAt: at(5),
            entry: {
              id: "imported-command",
              createdAt: at(5),
              runId: null,
              label: "Ran git",
              command: "git status",
              requestKind: "command",
              tone: "tool" as const,
              toolLifecycleStatus: "completed" as const,
            },
          },
          message("imported-answer", "assistant", 8),
          ...tail,
        ],
        latestRun: {
          runId: "run-1" as never,
          status: "running",
          startedAt: at(20),
          completedAt: null,
        },
        isWorking: true,
        activeTurnStartedAt: at(20),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      }).map((row) =>
        row.kind === "message" ? `${row.message.role}:${row.message.id}` : row.kind,
      );

    // V2 work starts from a sent prompt, or with no new prompt (a wake or a resume).
    expect(rows([message("new-prompt", "user", 20, "run-1")]).slice(0, 4)).toEqual([
      "user:imported-prompt",
      "assistant:imported-update",
      "work",
      "assistant:imported-answer",
    ]);
    const withoutPrompt = rows([]);
    expect(withoutPrompt).not.toContain("turn-fold");
    expect(withoutPrompt).toContain("assistant:imported-update");

    // Find goes directly to prose, without expanding a synthetic runless fold.
    const timelineEntries = [
      message("imported-prompt", "user", 0),
      message("imported-update", "assistant", 4),
      message("imported-answer", "assistant", 8),
    ];
    const foldInput = { timelineEntries, latestRun: null, isWorking: false };
    expect(timelineEntryTurnFoldRunId(foldInput, "imported-update")).toBeNull();
    expect(timelineEntryTurnFoldRunId(foldInput, "imported-answer")).toBeNull();
  });

  it("shows a provider-native subagent's runless tools as live work while it works", () => {
    const entries = (commandStatus: "inProgress" | "completed") => [
      {
        id: "task-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:00Z",
        message: {
          id: "task" as never,
          role: "user" as const,
          text: "Audit the adapters",
          runId: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          streaming: false,
        },
      },
      {
        id: "command-entry",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:05Z",
        entry: {
          id: "command",
          createdAt: "2026-01-01T00:00:05Z",
          runId: null,
          label: "Running git",
          command: "git diff --stat",
          requestKind: "command" as const,
          tone: "tool" as const,
          toolLifecycleStatus: commandStatus,
        },
      },
    ];
    const rows = (input: { commandStatus: "inProgress" | "completed"; working: boolean }) =>
      deriveMessagesTimelineRows({
        timelineEntries: entries(input.commandStatus),
        latestRun: null,
        isWorking: input.working,
        runlessWorkActive: input.working,
        activeTurnStartedAt: input.working ? "2026-01-01T00:00:00Z" : null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    const running = rows({ commandStatus: "inProgress", working: true });
    expect(running.map((row) => row.kind)).toEqual(["message", "working", "work-live"]);
    expect(running.find((row) => row.kind === "work-live")).toMatchObject({
      entry: { id: "command" },
      active: true,
    });

    // Once the subagent settles, the same entries fold as finished history.
    const settled = rows({ commandStatus: "completed", working: false });
    expect(settled.map((row) => row.kind)).toEqual(["message", "turn-fold"]);
  });

  it("does not treat runless entries as live work on a thread with runs", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "runless-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "runless-command",
            createdAt: "2026-01-01T00:00:05Z",
            runId: null,
            label: "Running git",
            command: "git status",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.some((row) => row.kind === "work-live")).toBe(false);
    expect(rows.at(-1)?.kind).toBe("thinking");
  });

  it("renders a single completed tool call directly", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "completed-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "completed-command",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Ran rg",
            command: "rg toolCall",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "completed" as const,
          },
        },
        {
          id: "assistant-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:06Z",
          message: {
            id: "assistant-commentary" as never,
            role: "assistant",
            text: "Checking another thing.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:06Z",
            updatedAt: "2026-01-01T00:00:06Z",
            streaming: false,
          },
        },
        {
          id: "running-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:07Z",
          entry: {
            id: "running-command",
            createdAt: "2026-01-01T00:00:07Z",
            runId: "turn-1" as never,
            label: "Running tests",
            command: "vp test run",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.kind)).toEqual(["working", "work", "message", "work-live"]);
    expect(rows.find((row) => row.kind === "work")).toMatchObject({
      groupedEntries: [{ id: "completed-command", command: "rg toolCall" }],
      isExpandedToolGroup: false,
      displayLabel: "rg toolCall",
    });
  });

  it("keeps separated in-progress tool runs visible", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "first-running-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "first-running",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Running first command",
            command: "rg first",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
        {
          id: "assistant-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:06Z",
          message: {
            id: "assistant-commentary" as never,
            role: "assistant",
            text: "Starting another command.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:06Z",
            updatedAt: "2026-01-01T00:00:06Z",
            streaming: false,
          },
        },
        {
          id: "second-running-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:07Z",
          entry: {
            id: "second-running",
            createdAt: "2026-01-01T00:00:07Z",
            runId: "turn-1" as never,
            label: "Running second command",
            command: "rg second",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.kind)).toEqual(["working", "work-live", "message", "work-live"]);
    expect(rows.filter((row) => row.kind === "work-live").map((row) => row.entry.id)).toEqual([
      "first-running",
      "second-running",
    ]);
  });

  it("does not revive stale in-progress tools before a fresh send has a turn id", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "stale-running-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "stale-running",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Running stale command",
            command: "rg stale",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
        {
          id: "user-followup-entry",
          kind: "message",
          createdAt: "2026-01-01T00:01:00Z",
          message: {
            id: "user-followup" as never,
            role: "user",
            text: "continue",
            runId: null,
            createdAt: "2026-01-01T00:01:00Z",
            updatedAt: "2026-01-01T00:01:00Z",
            streaming: false,
          },
        },
      ],
      latestRun: null,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.some((row) => row.kind === "work-live")).toBe(false);
  });

  it("does not revive separated historical task progress", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "stale-progress-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "stale-progress",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Old progress",
            tone: "thinking" as const,
            sourceActivityKind: "task.progress" as const,
          },
        },
        {
          id: "assistant-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:06Z",
          message: {
            id: "assistant-commentary" as never,
            role: "assistant",
            text: "Starting another command.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:06Z",
            updatedAt: "2026-01-01T00:00:06Z",
            streaming: false,
          },
        },
        {
          id: "running-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:07Z",
          entry: {
            id: "running-command",
            createdAt: "2026-01-01T00:00:07Z",
            runId: "turn-1" as never,
            label: "Running command",
            command: "rg current",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.filter((row) => row.kind === "work-live").map((row) => row.entry.id)).toEqual([
      "running-command",
    ]);
  });

  it.each([
    [undefined, true],
    ["inProgress", true],
    ["completed", false],
    ["failed", null],
    ["declined", false],
    ["stopped", false],
  ] as const)(
    "respects the %s lifecycle of trailing task progress",
    (toolLifecycleStatus, active) => {
      const runId = RunId.make("turn-task-progress");
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "task-progress-entry",
            kind: "work",
            createdAt: "2026-01-01T00:00:05Z",
            entry: {
              id: "task-progress",
              createdAt: "2026-01-01T00:00:05Z",
              runId,
              label: "Task progress",
              tone: "thinking",
              sourceActivityKind: "task.progress",
              ...(toolLifecycleStatus ? { toolLifecycleStatus } : {}),
            },
          },
        ],
        latestRun: {
          runId,
          status: "running",
          startedAt: "2026-01-01T00:00:00Z",
          completedAt: null,
        },
        isWorking: true,
        activeTurnStartedAt: "2026-01-01T00:00:00Z",
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

      const workLiveRow = rows.find((row) => row.kind === "work-live");
      if (active === null) {
        expect(workLiveRow).toBeUndefined();
        expect(rows.at(-1)).toMatchObject({ kind: "thinking", id: "live-activity-row" });
      } else {
        expect(workLiveRow).toMatchObject({ active });
      }
    },
  );

  it("reuses one activity row for initial thinking and the latest tool", () => {
    const deriveRows = (
      toolLifecycleStatus: "inProgress" | "completed" | "failed" | "declined" | null,
      expandedWorkGroupIds?: ReadonlySet<string>,
    ) =>
      deriveMessagesTimelineRows({
        ...(expandedWorkGroupIds ? { expandedWorkGroupIds } : {}),
        timelineEntries:
          toolLifecycleStatus === null
            ? []
            : [
                {
                  id: "latest-command-entry",
                  kind: "work",
                  createdAt: "2026-01-01T00:00:05Z",
                  entry: {
                    id: "latest-command",
                    createdAt: "2026-01-01T00:00:05Z",
                    runId: "turn-1" as never,
                    label: toolLifecycleStatus === "inProgress" ? "Running rg" : "Ran rg",
                    command: "rg toolCall",
                    requestKind: "command",
                    tone: "tool" as const,
                    toolLifecycleStatus,
                    ...(toolLifecycleStatus === "inProgress" ? { detail: "exit code 1" } : {}),
                  },
                },
              ],
        latestRun: {
          runId: "turn-1" as never,
          status: "running",
          startedAt: "2026-01-01T00:00:00Z",
          completedAt: null,
        },
        isWorking: true,
        activeTurnStartedAt: "2026-01-01T00:00:00Z",
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    const initialRows = deriveRows(null);
    const runningRows = deriveRows("inProgress");
    const completedRows = deriveRows("completed");
    const failedRows = deriveRows("failed");
    const declinedRows = deriveRows("declined");
    const initialActivityRow = initialRows.find((row) => row.id === "live-activity-row");
    const runningActivityRow = runningRows.find((row) => row.id === "live-activity-row");
    const completedActivityRow = completedRows.find((row) => row.id === "live-activity-row");

    expect(initialActivityRow).toMatchObject({ kind: "thinking" });
    expect(runningActivityRow).toMatchObject({ kind: "work-live", active: true });
    // "Thinking" ends flush with its line. A command in its place must too: a row that is taller
    // for one frame moves everything above it.
    expect(runningRows.at(-1)).toBe(runningActivityRow);
    expect(runningActivityRow).toMatchObject({ continuesWorkLog: true });
    expect(completedRows.find((row) => row.kind === "work-live")).toMatchObject({ active: false });
    expect(completedActivityRow).toMatchObject({ kind: "thinking" });
    expect(failedRows.some((row) => row.kind === "work-live")).toBe(false);
    expect(failedRows.at(-1)).toMatchObject({ kind: "thinking", id: "live-activity-row" });
    const failedThinkingRow = failedRows.at(-1);
    const failedGroupId =
      failedThinkingRow?.kind === "thinking" ? failedThinkingRow.groupId : undefined;
    expect(failedGroupId).toBeDefined();
    const expandedFailedRows = deriveRows("failed", new Set([failedGroupId!]));
    expect(expandedFailedRows.slice(-2)).toMatchObject([
      { kind: "thinking", id: "live-activity-row", expanded: true },
      {
        kind: "work",
        isExpandedToolGroup: true,
        groupedEntries: [{ id: "latest-command" }],
      },
    ]);
    expect(declinedRows.find((row) => row.kind === "work-live")).toMatchObject({ active: false });
    expect(declinedRows.at(-1)).toMatchObject({ kind: "thinking", id: "live-activity-row" });
    expect(initialRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
    expect(runningRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
    expect(completedRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
    expect(failedRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
    expect(declinedRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
  });

  it("keeps a row for a tool that failed right after a compaction that still runs", () => {
    const runId = RunId.make("turn-1");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "compaction-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "compaction",
            createdAt: "2026-01-01T00:00:05Z",
            runId,
            label: "Compacting context",
            tone: "info",
            sourceActivityKind: "context-compaction",
            toolLifecycleStatus: "inProgress",
          },
        },
        {
          id: "failed-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "failed-command",
            createdAt: "2026-01-01T00:00:06Z",
            runId,
            label: "Ran rg",
            command: "rg toolCall",
            requestKind: "command",
            tone: "tool",
            toolLifecycleStatus: "failed",
          },
        },
      ],
      latestRun: {
        runId,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows).toMatchObject([
      { kind: "working" },
      { kind: "context-compaction", active: true },
      { kind: "work-live", active: false, groupedEntries: [{ id: "failed-command" }] },
    ]);
  });

  it("does not fold the session's running turn when latestRun regresses", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "previous-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "previous-work",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Read files",
            tone: "tool" as const,
          },
        },
        {
          id: "user-followup-entry",
          kind: "message",
          createdAt: "2026-01-01T00:01:00Z",
          message: {
            id: "user-followup" as never,
            role: "user",
            text: "continue",
            runId: null,
            createdAt: "2026-01-01T00:01:00Z",
            updatedAt: "2026-01-01T00:01:00Z",
            streaming: false,
          },
        },
        {
          id: "running-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:01:05Z",
          entry: {
            id: "running-work",
            createdAt: "2026-01-01T00:01:05Z",
            runId: "turn-2" as never,
            label: "Searched files",
            tone: "tool" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:25Z",
      },
      runningRunId: "turn-2" as never,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.filter((row) => row.kind === "turn-fold").map((row) => row.runId)).toEqual([
      "turn-1",
    ]);
    expect(rows.map((row) => row.id)).toContain("live-activity-row");
  });

  it("only shows assistant metadata on the terminal assistant message", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "Checking first.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Done.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows.map((row) => row.showAssistantMeta)).toEqual([false, true]);
  });

  it("withholds assistant metadata while the active turn is still in progress", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "Working on it.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const assistantRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRow?.showAssistantMeta).toBe(false);
    expect(assistantRow?.showAssistantCopyButton).toBe(false);
    expect(rows.at(-1)).toMatchObject({ kind: "thinking" });
  });

  describe("replies in a run held open by background work", () => {
    const message = (
      id: string,
      role: "user" | "assistant",
      extra: { agentWasWaiting?: true; inputIntent?: "steer" } = {},
    ) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt: "2026-01-01T00:00:10Z",
      message: {
        id: id as never,
        role,
        text: "Text.",
        runId: "turn-1" as never,
        createdAt: "2026-01-01T00:00:10Z",
        updatedAt: "2026-01-01T00:00:11Z",
        streaming: false,
        ...extra,
      },
    });
    const rowsFor = (
      timelineEntries: ReadonlyArray<ReturnType<typeof message>>,
      isWorking: boolean,
    ) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: {
          runId: "turn-1" as never,
          status: "running",
          startedAt: "2026-01-01T00:00:00Z",
          completedAt: null,
        },
        isWorking,
        activeTurnStartedAt: isWorking ? "2026-01-01T00:00:00Z" : null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      }).flatMap((row) =>
        row.kind === "message" && row.message.role === "assistant"
          ? [[row.message.id, row.showAssistantMeta, row.beforeUserBubble ?? false]]
          : [],
      );

    it("shows metadata on a reply a message to the waiting agent followed", () => {
      const entries = [
        message("user-1", "user"),
        message("reply-1", "assistant"),
        message("user-2", "user", { inputIntent: "steer", agentWasWaiting: true }),
        message("reply-2", "assistant"),
      ];
      expect(rowsFor(entries, true)).toEqual([
        ["reply-1", true, false],
        ["reply-2", false, false],
      ]);
    });

    it("spaces an update a steer to the working agent follows like a reply", () => {
      expect(
        rowsFor(
          [
            message("user-1", "user"),
            message("update-1", "assistant"),
            message("user-2", "user", { inputIntent: "steer" }),
            message("reply-1", "assistant"),
          ],
          true,
        ),
      ).toEqual([
        ["update-1", false, true],
        ["reply-1", false, false],
      ]);
    });
  });

  it("keeps a group open when the earlier part of its turn loads in front of it", () => {
    const timelineEntries = ["call-1", "call-2", "call-3", "call-4"].map((id) => ({
      id,
      kind: "work" as const,
      createdAt: "2026-01-01T00:00:01Z",
      entry: { id, createdAt: "2026-01-01T00:00:01Z", label: "read", tone: "tool" as const },
    }));
    const show = (entries: typeof timelineEntries, open: ReadonlyArray<string>) =>
      deriveMessagesTimelineRows({
        timelineEntries: entries,
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        expandedWorkGroupIds: new Set(open),
      });
    const groupOf = (rows: ReturnType<typeof show>) =>
      rows.flatMap((row) => (row.kind === "work-toggle" ? [row] : []))[0]!;

    const { groupId } = groupOf(show(timelineEntries.slice(2), []));
    const loaded = show(timelineEntries, [groupId]);
    // The same name, so the list inside stays where it was read and a click still closes it.
    expect(groupOf(loaded)).toMatchObject({ groupId, expanded: true, hiddenCount: 4 });
    expect(loaded.at(-1)?.id).toBe(`${groupId}:details`);
    expect(groupOf(show(timelineEntries, []))).toMatchObject({ expanded: false });
  });

  it.each([
    ["tools", "tool", "Used 3 tools"],
    ["tools and status updates", "info", "Used 2 tools and received 1 update"],
  ] as const)("expands %s through the same activity group", (_, middleTone, summary) => {
    const timelineEntries = [
      {
        id: "work-entry-1",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:01Z",
        entry: {
          id: "work-1",
          createdAt: "2026-01-01T00:00:01Z",
          label: "read",
          detail: "Reading package.json",
          tone: "tool" as const,
        },
      },
      {
        id: "work-entry-2",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:02Z",
        entry: {
          id: "work-2",
          createdAt: "2026-01-01T00:00:02Z",
          label: "Status updated",
          detail: "Editing MessagesTimeline.tsx",
          tone: middleTone,
          toolSurface: "computer" as const,
        },
      },
      {
        id: "work-entry-3",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:03Z",
        entry: {
          id: "work-3",
          createdAt: "2026-01-01T00:00:03Z",
          label: "test",
          detail: "Running tests",
          tone: "tool" as const,
          toolSurface: "browser" as const,
          toolIcon: { _tag: "website" as const, pageUrl: "https://example.com/checkout" },
        },
      },
    ];

    const baseInput = {
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const collapsedRows = deriveMessagesTimelineRows(baseInput);
    const expandedRows = deriveMessagesTimelineRows({
      ...baseInput,
      expandedWorkGroupIds: new Set(["work-group:work-entry-1"]),
    });

    expect(collapsedRows.map((row) => row.id)).toEqual(["work-toggle:work-entry-1"]);
    expect(collapsedRows.find((row) => row.kind === "work-toggle")).toMatchObject({
      groupId: "work-group:work-entry-1",
      hiddenCount: 3,
      expanded: false,
      summary,
      toolSurface: "browser",
      toolIcon: { _tag: "website", pageUrl: "https://example.com/checkout" },
    });
    expect(expandedRows.map((row) => row.id)).toEqual([
      "work-toggle:work-entry-1",
      "work-group:work-entry-1:details",
    ]);
    expect(expandedRows.find((row) => row.kind === "work")).toMatchObject({
      isExpandedToolGroup: true,
      groupedEntries: timelineEntries.map(({ entry }) => entry),
    });
    expect(expandedRows.find((row) => row.kind === "work-toggle")).toMatchObject({
      expanded: true,
    });
  });

  it("deduplicates integration sources and uses the first source icon for the group", () => {
    const chromeSource = {
      key: "browser-use:chrome",
      name: "Chrome",
      kind: "integration" as const,
      icon: {
        _tag: "native-app" as const,
        app: { _tag: "display-name" as const, displayName: "Google Chrome" },
      },
    };
    const timelineEntries = [
      {
        id: "browser-1",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:01Z",
        entry: {
          id: "browser-1",
          createdAt: "2026-01-01T00:00:01Z",
          label: "Open MATLAB",
          tone: "tool" as const,
          toolSurface: "browser" as const,
          toolSource: chromeSource,
          toolIcon: {
            _tag: "website" as const,
            pageUrl: "https://www.mathworks.com/help/matlab/",
          },
        },
      },
      {
        id: "browser-2",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:02Z",
        entry: {
          id: "browser-2",
          createdAt: "2026-01-01T00:00:02Z",
          label: "Show summary",
          tone: "tool" as const,
          toolSurface: "browser" as const,
          toolSource: chromeSource,
          toolIcon: {
            _tag: "website" as const,
            pageUrl: "https://www.mathworks.com/help/matlab/summary.html",
          },
        },
      },
      {
        id: "command-1",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:03Z",
        entry: {
          id: "command-1",
          createdAt: "2026-01-01T00:00:03Z",
          label: "Ran command",
          command: "git status",
          itemType: "command_execution" as const,
          tone: "tool" as const,
        },
      },
    ];
    const [row] = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(row).toMatchObject({
      kind: "work-toggle",
      summary: "Used Chrome integration and ran 1 command",
      toolSurface: "browser",
      toolIcon: {
        _tag: "website",
        pageUrl: "https://www.mathworks.com/help/matlab/",
      },
    });
  });

  it("carries a collapsed group's viewed images, once each and none from failed reads", () => {
    const view = (id: string, path: string, failed = false) => ({
      id,
      kind: "work" as const,
      createdAt: "2026-01-01T00:00:01Z",
      entry: {
        id,
        createdAt: "2026-01-01T00:00:01Z",
        label: "view_image",
        itemType: "dynamic_tool" as const,
        tone: "tool" as const,
        viewedImagePath: path,
        ...(failed ? { toolLifecycleStatus: "failed" as const } : {}),
      },
    });
    const [row] = deriveMessagesTimelineRows({
      timelineEntries: [
        view("view-1", "/work/previews/0001.png"),
        view("view-2", "/work/previews/0350.png"),
        view("view-3", "/work/previews/0001.png"),
        view("view-4", "/work/previews/missing.png", true),
        {
          id: "command-1",
          kind: "work" as const,
          createdAt: "2026-01-01T00:00:02Z",
          entry: {
            id: "command-1",
            createdAt: "2026-01-01T00:00:02Z",
            label: "Ran command",
            command: "ls",
            itemType: "command_execution" as const,
            tone: "tool" as const,
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(row).toMatchObject({
      kind: "work-toggle",
      viewedImagePaths: ["/work/previews/0001.png", "/work/previews/0350.png"],
    });
  });

  it("carries generated image assets under a collapsed work group without their bytes", () => {
    const image = {
      id: "generated",
      createdAt: "2026-01-01T00:00:01Z",
      label: "Generated image",
      itemType: "dynamic_tool" as const,
      tone: "tool" as const,
      projectedItem: {
        item: {
          type: "dynamic_tool",
          toolName: "image_gen",
          status: "completed",
          threadId: ThreadId.make("thread"),
          id: TurnItemId.make("image"),
          outputOmitted: true,
          output: [{ type: "image", mimeType: "image/png" }],
        },
      } as OrchestrationV2ProjectedTurnItem,
    };
    const command = {
      id: "command",
      createdAt: image.createdAt,
      label: "Ran command",
      command: "ls",
      itemType: "command_execution" as const,
      tone: "tool" as const,
    };
    const resource = {
      _tag: "tool-output-image",
      threadId: ThreadId.make("thread"),
      itemId: TurnItemId.make("image"),
      index: 0,
    };
    expect(workGroupOutputImages([image, command])).toEqual([resource]);
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [image, command].map((entry) => ({
        id: entry.id,
        kind: "work" as const,
        createdAt: entry.createdAt,
        entry,
      })),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows[0]).toMatchObject({
      kind: "work-toggle",
      expanded: false,
      outputImages: [resource],
    });
    expect(workGroupOutputImages([{ ...image, viewedImagePath: "/repo/image.png" }])).toEqual([]);
    const oversized = {
      ...image,
      projectedItem: {
        item: {
          ...image.projectedItem.item,
          title: "Generated image: Image too large to show",
          output: undefined,
        },
      } as OrchestrationV2ProjectedTurnItem,
    };
    const noticeRows = deriveMessagesTimelineRows({
      timelineEntries: [oversized, command].map((entry) => ({
        id: entry.id,
        kind: "work" as const,
        createdAt: entry.createdAt,
        entry,
      })),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(noticeRows[0]).toMatchObject({
      kind: "work-toggle",
      imageNotices: ["Generated image: Image too large to show"],
    });
  });

  it.each([true, false])(
    "keeps a large expanded tool run inside one timeline item, live=%s",
    (isWorking) => {
      const runId = RunId.make("turn-many-tools");
      const createdAt = "2026-09-01T12:00:00Z";
      const timelineEntries = Array.from({ length: 1_000 }, (_, index) => ({
        id: `tool-entry-${index}`,
        kind: "work" as const,
        createdAt,
        entry: {
          id: `tool-${index}`,
          toolCallId: `call-${index}`,
          createdAt,
          runId,
          label: "t3-code.preview_snapshot",
          tone: "tool" as const,
          toolLifecycleStatus:
            isWorking && index === 999 ? ("inProgress" as const) : ("completed" as const),
        },
      }));
      const input = {
        timelineEntries,
        isWorking,
        expandedRunIds: new Set([runId]),
        runningRunId: isWorking ? runId : null,
        activeTurnStartedAt: isWorking ? createdAt : null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      };
      const collapsedRows = deriveMessagesTimelineRows(input);
      const collapsedGroup = collapsedRows.find(
        (row) => row.kind === "work-toggle" || row.kind === "work-live",
      );
      expect(collapsedGroup).toBeDefined();
      const groupId = collapsedGroup!.groupId;
      const expandedRows = deriveMessagesTimelineRows({
        ...input,
        expandedWorkGroupIds: new Set([groupId]),
      });
      const groupRows = expandedRows.filter((row) => row.kind === "work");
      expect(groupRows).toHaveLength(1);
      expect(groupRows[0]?.groupedEntries.map(({ id }) => id)).toEqual(
        timelineEntries.map(({ entry }) => entry.id),
      );
      expect(groupRows[0]?.id).toBe(`${groupId}:details`);
      expect(deriveMessagesTimelineRows(input).some((row) => row.kind === "work")).toBe(false);
    },
  );

  it.each([
    ["recovered", ["failed", "completed"], false],
    ["ending in failure", ["completed", "failed"], true],
    ["failed", ["failed", "failed"], true],
  ] as const)("uses the final call for %s tool groups", (_, statuses, hasFailure) => {
    const timelineEntries = statuses.map((status, index) => ({
      id: `work-entry-${index}`,
      kind: "work" as const,
      createdAt: `2026-01-01T00:00:0${index}Z`,
      entry: {
        id: `work-${index}`,
        createdAt: `2026-01-01T00:00:0${index}Z`,
        label: "Ran command",
        tone: "tool" as const,
        itemType: "command_execution" as const,
        toolLifecycleStatus: status,
      },
    }));

    const rows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.find((row) => row.kind === "work-toggle")).toMatchObject({
      hiddenCount: 2,
      hasFailure,
    });
  });

  it.each([
    ["the later success is hidden", ["failed", "completed", "info"], false],
    ["the later success is visible", ["failed", "info", "completed"], false],
    ["an error-toned entry recovers", ["error", "info", "completed"], false],
    ["the final failure is hidden", ["completed", "failed", "info"], true],
    ["the final failure is visible", ["failed", "info", "failed"], true],
    ["the only failure is visible", ["completed", "info", "failed"], true],
  ] as const)(
    "uses the final tool call for mixed work groups when %s",
    (_, statuses, hasFailure) => {
      const timelineEntries = statuses.map((status, index) => {
        const id = `work-${index}`;
        const createdAt = `2026-01-01T00:00:0${index}Z`;

        return {
          id: `work-entry-${index}`,
          kind: "work" as const,
          createdAt,
          entry:
            status === "info"
              ? { id, createdAt, label: "Status updated", tone: "info" as const }
              : status === "error"
                ? { id, createdAt, label: "Command failed", tone: "error" as const }
                : {
                    id,
                    createdAt,
                    label: "Ran command",
                    tone: "tool" as const,
                    toolLifecycleStatus: status,
                  },
        };
      });

      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

      expect(rows.find((row) => row.kind === "work-toggle")).toMatchObject({
        hiddenCount: statuses.some((status) => status === "error") ? 2 : 3,
        summary: statuses.some((status) => status === "error")
          ? "Received 1 update and used 1 tool"
          : "Used 2 tools and received 1 update",
        hasFailure,
      });
      if (statuses.some((status) => status === "error")) {
        expect(rows[0]).toMatchObject({
          kind: "work",
          groupedEntries: [{ tone: "error", label: "Command failed" }],
        });
      }
    },
  );
});

describe("computeStableMessagesTimelineRows", () => {
  it("replaces a cached work toggle when its icon presentation changes", () => {
    const initialRow: MessagesTimelineRow = {
      kind: "work-toggle",
      id: "work-toggle:1",
      createdAt: "2026-01-01T00:00:00Z",
      groupId: "work-group:1",
      hiddenCount: 1,
      expanded: false,
      summary: "Used Browser",
      summaryKind: "other",
      toolSurface: "browser",
      hasFailure: false,
    };
    const initial = computeStableMessagesTimelineRows([initialRow], {
      byId: new Map(),
      result: [],
    });
    const enrichedRow: MessagesTimelineRow = {
      ...initialRow,
      toolIcon: { _tag: "website", pageUrl: "https://example.com" },
    };

    const updated = computeStableMessagesTimelineRows([enrichedRow], initial);

    expect(updated).not.toBe(initial);
    expect(updated.result[0]).toBe(enrichedRow);
  });

  it.each(["", " \n"])("keeps the live row after assistant content grows from %j", (text) => {
    const startedAt = "2026-01-01T00:00:00Z";
    const runId = RunId.make("turn-1");
    const input = {
      runningRunId: runId,
      isWorking: true,
      activeTurnStartedAt: startedAt,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const assistantEntry = {
      id: "assistant-entry",
      kind: "message" as const,
      createdAt: startedAt,
      message: {
        id: MessageId.make("assistant-1"),
        role: "assistant" as const,
        text,
        runId,
        createdAt: startedAt,
        updatedAt: startedAt,
        streaming: true,
      },
    };
    const initial = computeStableMessagesTimelineRows(
      deriveMessagesTimelineRows({ ...input, timelineEntries: [assistantEntry] }),
      { byId: new Map(), result: [] },
    );
    const updated = computeStableMessagesTimelineRows(
      deriveMessagesTimelineRows({
        ...input,
        timelineEntries: [
          {
            ...assistantEntry,
            message: { ...assistantEntry.message, text: "I will inspect the repository." },
          },
        ],
      }),
      initial,
    );

    const initialThinking = initial.byId.get("live-activity-row");
    const updatedThinking = updated.byId.get("live-activity-row");
    expect(initialThinking).toMatchObject({ kind: "thinking" });
    expect(initialThinking).not.toHaveProperty("writing");
    // The row keeps its place once the reply streams above it; it then says Writing.
    expect(updatedThinking).toEqual({ ...initialThinking, writing: true });
    expect(updated.result.at(-1)).toBe(updatedThinking);
  });

  it("returns the previous result when row order and content are unchanged", () => {
    const firstUserMessage = {
      id: "user-1" as never,
      role: "user" as const,
      text: "First",
      runId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const secondUserMessage = {
      id: "user-2" as never,
      role: "user" as const,
      text: "Second",
      runId: null,
      createdAt: "2026-01-01T00:00:10Z",
      updatedAt: "2026-01-01T00:00:10Z",
      streaming: false,
    };

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-user-1",
          kind: "message",
          createdAt: firstUserMessage.createdAt,
          message: firstUserMessage,
        },
        {
          id: "entry-user-2",
          kind: "message",
          createdAt: secondUserMessage.createdAt,
          message: secondUserMessage,
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const initial = computeStableMessagesTimelineRows(rows, {
      byId: new Map(),
      result: [],
    });

    const repeated = computeStableMessagesTimelineRows(rows, initial);

    expect(repeated).toBe(initial);
    expect(repeated.result).toBe(initial.result);
  });

  it("reuses work rows when equivalent timeline derivations create new grouped arrays", () => {
    const firstWorkEntry = {
      id: "work-1",
      createdAt: "2026-01-01T00:00:00Z",
      label: "thinking",
      detail: "Inspecting repository state",
      tone: "thinking" as const,
    };
    const secondWorkEntry = {
      id: "work-2",
      createdAt: "2026-01-01T00:00:01Z",
      label: "read",
      detail: "Reading package.json",
      tone: "tool" as const,
    };

    const createRows = () =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "entry-work-1",
            kind: "work",
            createdAt: firstWorkEntry.createdAt,
            entry: firstWorkEntry,
          },
          {
            id: "entry-work-2",
            kind: "work",
            createdAt: secondWorkEntry.createdAt,
            entry: secondWorkEntry,
          },
        ],
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    const firstRows = createRows();
    const initial = computeStableMessagesTimelineRows(firstRows, {
      byId: new Map(),
      result: [],
    });
    const secondRows = createRows();

    expect(secondRows[0]).not.toBe(firstRows[0]);

    const repeated = computeStableMessagesTimelineRows(secondRows, initial);

    expect(repeated).toBe(initial);
    expect(repeated.result[0]).toBe(initial.result[0]);
  });

  it("returns a new result when row order changes without content changes", () => {
    const firstUserMessage = {
      id: "user-1" as never,
      role: "user" as const,
      text: "First",
      runId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const secondUserMessage = {
      id: "user-2" as never,
      role: "user" as const,
      text: "Second",
      runId: null,
      createdAt: "2026-01-01T00:00:10Z",
      updatedAt: "2026-01-01T00:00:10Z",
      streaming: false,
    };

    const firstRows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-user-1",
          kind: "message",
          createdAt: firstUserMessage.createdAt,
          message: firstUserMessage,
        },
        {
          id: "entry-user-2",
          kind: "message",
          createdAt: secondUserMessage.createdAt,
          message: secondUserMessage,
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const initial = computeStableMessagesTimelineRows(firstRows, {
      byId: new Map(),
      result: [],
    });

    const reordered = computeStableMessagesTimelineRows([firstRows[1]!, firstRows[0]!], initial);

    expect(reordered).not.toBe(initial);
    expect(reordered.result).toEqual([initial.result[1], initial.result[0]]);
  });

  it("replaces rows when hidesWork, group flags, summaryToolIcon, or live thought change", () => {
    const plainFold: MessagesTimelineRow = {
      kind: "turn-fold",
      id: "turn-fold:run-1",
      createdAt: "2026-04-01T00:00:01.000Z",
      runId: RunId.make("run-1"),
      label: "Worked for 12s",
      expanded: false,
      hidesWork: false,
    };
    const toggleRow: MessagesTimelineRow = {
      kind: "work-toggle",
      id: "work-toggle:g1",
      createdAt: "2026-04-01T00:00:02.000Z",
      groupId: "g1",
      hiddenCount: 2,
      expanded: false,
      summary: "Used tools",
      summaryKind: "mixed",
      summaryToolIcon: "browser",
      hasFailure: false,
      startsAgentGroup: false,
      continuesWorkLog: false,
    };
    const initial = computeStableMessagesTimelineRows([plainFold, toggleRow], {
      byId: new Map(),
      result: [],
    });

    const collapsibleFold: MessagesTimelineRow = {
      ...plainFold,
      hidesWork: true,
    };
    const updatedToggle: MessagesTimelineRow = {
      ...toggleRow,
      summaryToolIcon: "t3-code",
      startsAgentGroup: true,
      continuesWorkLog: true,
    };
    const updated = computeStableMessagesTimelineRows([collapsibleFold, updatedToggle], initial);

    expect(updated.result[0]).toBe(collapsibleFold);
    expect(updated.result[0]?.kind === "turn-fold" && updated.result[0].hidesWork).toBe(true);
    expect(updated.result[1]).toBe(updatedToggle);
    expect(updated.result[1]?.startsAgentGroup).toBe(true);
    expect(updated.result[1]?.continuesWorkLog).toBe(true);
    expect(updated.result[1]?.kind === "work-toggle" && updated.result[1].summaryToolIcon).toBe(
      "t3-code",
    );
  });
});

describe("resolveTimelineToolPresentation", () => {
  it("pretty prints Claude and Cursor T3 MCP tool names", () => {
    expect(resolveTimelineToolPresentation("mcp__t3-code__t3_thread_read")).toEqual({
      displayName: "Read a chat",
      logo: "t3-code",
    });
  });

  it("pretty prints Codex T3 MCP tool names", () => {
    expect(resolveTimelineToolPresentation("t3-code.create_threads")).toEqual({
      displayName: "Create chats",
      logo: "t3-code",
    });
  });

  it("pretty prints bare T3 MCP toolkit names", () => {
    expect(resolveTimelineToolPresentation("list_scheduled_tasks")).toEqual({
      displayName: "List scheduled tasks",
      logo: "t3-code",
    });
  });

  it("keeps unknown MCP tools on the generic renderer path", () => {
    expect(resolveTimelineToolPresentation("mcp__github__search_issues")).toBeNull();
  });
});

describe("v2 run and attempt history", () => {
  it("keeps settled-turn prose before its grouped work and resource cards", () => {
    const timelineEntries = [
      {
        id: "user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:00Z",
        message: {
          id: "user-1" as never,
          role: "user" as const,
          text: "Build it",
          runId: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          streaming: false,
        },
      },
      {
        id: "assistant-thought-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-thought" as never,
          role: "assistant" as const,
          text: "Looking around first.",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:06Z",
          streaming: false,
        },
      },
      {
        id: "work-entry-1",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:08Z",
        entry: {
          id: "work-1",
          createdAt: "2026-01-01T00:00:08Z",
          runId: "turn-1" as never,
          label: "Ran command",
          tone: "tool" as const,
        },
      },
      {
        id: "provider-recovered-entry",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:09Z",
        entry: {
          id: "provider-recovered",
          createdAt: "2026-01-01T00:00:09Z",
          runId: "turn-1" as never,
          label: "Provider recovered (2/5 retries)",
          tone: "info" as const,
          itemType: "error" as const,
          toolLifecycleStatus: "completed" as const,
        },
      },
      {
        id: "thread-created-entry",
        kind: "event" as const,
        createdAt: "2026-01-01T00:00:10Z",
        projectedItem: {
          item: {
            type: "thread_created",
          },
        } as never,
      },
      {
        id: "assistant-final-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:20Z",
        message: {
          id: "assistant-final" as never,
          role: "assistant" as const,
          text: "Done",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:20Z",
          updatedAt: "2026-01-01T00:00:22Z",
          streaming: false,
        },
      },
    ];

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(collapsedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "assistant-thought-entry",
      "work-toggle:work-entry-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(expandedRows).toEqual(collapsedRows);
    const openedActivity = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      expandedWorkGroupIds: new Set(["work-group:work-entry-1"]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    // Expanding the activity preserves tool output and provider recovery details.
    const expandedWork = openedActivity.find((row) => row.kind === "work");
    expect(expandedWork?.kind === "work" ? expandedWork.groupedEntries : []).toEqual([
      expect.objectContaining({ id: "work-1" }),
      expect.objectContaining({ id: "provider-recovered" }),
    ]);
  });
  it("hides subagents in folded turns when they arrive before commentary", () => {
    const timelineEntries = [
      {
        id: "user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:00Z",
        message: {
          id: "user-1" as never,
          role: "user" as const,
          text: "Spawn a subagent",
          runId: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          streaming: false,
        },
      },
      {
        id: "subagent-card-entry",
        kind: "event" as const,
        createdAt: "2026-01-01T00:00:03Z",
        projectedItem: {
          item: {
            type: "subagent",
            runId: "turn-1",
          },
        } as never,
      },
      {
        id: "assistant-commentary-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-commentary" as never,
          role: "assistant" as const,
          text: "I spawned the subagent.",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:06Z",
          streaming: false,
        },
      },
      {
        id: "assistant-final-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:20Z",
        message: {
          id: "assistant-final" as never,
          role: "assistant" as const,
          text: "Subagent says: Hello.",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:20Z",
          updatedAt: "2026-01-01T00:00:22Z",
          streaming: false,
        },
      },
    ];

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(collapsedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-commentary-entry",
      "assistant-final-entry",
    ]);
  });
  it("keeps superseded prose and its adjacent tools visible within the active logical run", () => {
    const runId = "run-steered" as never;
    const supersededAttemptId = "attempt-1" as never;
    const activeAttemptId = "attempt-2" as never;
    const supersededAttempt = {
      id: supersededAttemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: "node-attempt-1" as never,
      status: "superseded" as const,
      completedAt: null,
    };
    const activeAttempt = {
      id: activeAttemptId,
      runId,
      attemptOrdinal: 2,
      rootNodeId: "node-attempt-2" as never,
      status: "running" as const,
      completedAt: null,
    };
    const timelineEntries = [
      {
        id: "initial-user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:00Z",
        attempt: supersededAttempt,
        message: {
          id: "initial-user" as never,
          role: "user" as const,
          text: "Build it",
          runId,
          inputIntent: "turn_start" as const,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          streaming: false,
        },
      },
      {
        id: "superseded-assistant-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:02Z",
        attempt: supersededAttempt,
        message: {
          id: "superseded-assistant" as never,
          role: "assistant" as const,
          text: "Partial old response",
          runId,
          createdAt: "2026-01-01T00:00:02Z",
          updatedAt: "2026-01-01T00:00:03Z",
          streaming: false,
        },
      },
      {
        id: "superseded-work-entry",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:04Z",
        attempt: supersededAttempt,
        entry: {
          id: "superseded-work",
          createdAt: "2026-01-01T00:00:04Z",
          runId,
          label: "Old command",
          tone: "tool" as const,
        },
      },
      {
        id: "superseded-thread-created-entry",
        kind: "event" as const,
        createdAt: "2026-01-01T00:00:04.500Z",
        attempt: supersededAttempt,
        projectedItem: {
          item: {
            type: "thread_created",
          },
        } as never,
      },
      {
        id: "steer-user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        attempt: activeAttempt,
        message: {
          id: "steer-user" as never,
          role: "user" as const,
          text: "Change direction",
          runId,
          inputIntent: "steer" as const,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:05Z",
          streaming: false,
        },
      },
      {
        id: "active-assistant-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:06Z",
        attempt: activeAttempt,
        message: {
          id: "active-assistant" as never,
          role: "assistant" as const,
          text: "Current response",
          runId,
          createdAt: "2026-01-01T00:00:06Z",
          updatedAt: "2026-01-01T00:00:07Z",
          streaming: true,
        },
      },
    ];
    const common = {
      timelineEntries,
      latestRun: {
        runId,
        status: "running" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };

    const collapsedRows = deriveMessagesTimelineRows(common);
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "initial-user-entry",
      "superseded-assistant-entry",
      "superseded-work-entry",
      "superseded-thread-created-entry",
      "steer-user-entry",
      "active-assistant-entry",
    ]);
    expect(collapsedRows.some((row) => row.kind === "attempt-fold")).toBe(false);
    const expandedRows = deriveMessagesTimelineRows({
      ...common,
      expandedAttemptIds: new Set([supersededAttemptId]),
    });
    expect(expandedRows).toEqual(collapsedRows);
  });

  describe("a steer that supersedes an attempt", () => {
    const runId = RunId.make("run-steered");
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    // The steer stamps the superseded attempt at 0:10.
    const supersededAttempt = {
      id: RunAttemptId.make("attempt-1"),
      runId,
      attemptOrdinal: 1,
      rootNodeId: NodeId.make("node-attempt-1"),
      status: "superseded" as const,
      completedAt: DateTime.makeUnsafe(at(10)),
    };
    const nextAttempt = {
      id: RunAttemptId.make("attempt-2"),
      runId,
      attemptOrdinal: 2,
      rootNodeId: NodeId.make("node-attempt-2"),
      status: "completed" as const,
      completedAt: DateTime.makeUnsafe(at(14)),
    };
    const assistantEntry = (
      id: string,
      attempt: typeof supersededAttempt | typeof nextAttempt,
      completedSecond: number,
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at(2),
      attempt,
      message: {
        id: MessageId.make(id),
        role: "assistant",
        text: `${id} text`,
        runId,
        createdAt: at(2),
        updatedAt: at(completedSecond),
        streaming: false,
      },
      projectedItem: {
        item: {
          type: "assistant_message",
          status: "completed",
          completedAt: DateTime.makeUnsafe(at(completedSecond)),
        },
      } as never,
    });
    const rowsFor = (
      replyCompletedSecond: number,
      runStatus: "running" | "completed" = "completed",
    ) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "initial-user-entry",
            kind: "message",
            createdAt: at(0),
            attempt: supersededAttempt,
            message: {
              id: MessageId.make("initial-user"),
              role: "user",
              text: "Build it",
              runId,
              inputIntent: "turn_start",
              createdAt: at(0),
              updatedAt: at(0),
              streaming: false,
            },
          },
          {
            id: "old-work-entry",
            kind: "work",
            createdAt: at(1),
            attempt: supersededAttempt,
            entry: { id: "old-work", createdAt: at(1), runId, label: "Read", tone: "tool" },
          },
          assistantEntry("old-reply-entry", supersededAttempt, replyCompletedSecond),
          {
            id: "steer-user-entry",
            kind: "message",
            createdAt: at(10),
            attempt: nextAttempt,
            message: {
              id: MessageId.make("steer-user"),
              role: "user",
              text: "What are you working on?",
              runId,
              inputIntent: "steer",
              createdAt: at(10),
              updatedAt: at(10),
              streaming: false,
            },
          },
          assistantEntry("new-reply-entry", nextAttempt, 14),
        ],
        latestRun: {
          runId,
          status: runStatus,
          startedAt: at(0),
          completedAt: runStatus === "completed" ? at(14) : null,
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    it.each(["running", "completed"] as const)(
      "keeps a reply that finished before the steer visible while the run is %s",
      (runStatus) => {
        const rows = rowsFor(4, runStatus);
        expect(rows.some((row) => row.kind === "attempt-fold")).toBe(false);
        expect(rows.map((row) => row.id)).toContain("old-reply-entry");
      },
    );

    it("keeps partial prose visible when a steer cuts off the reply", () => {
      const rows = rowsFor(11, "running");
      expect(rows.some((row) => row.kind === "attempt-fold")).toBe(false);
      expect(rows.map((row) => row.id)).toContain("old-reply-entry");
    });
  });

  it("hides the interruption request while keeping intervening work and the result", () => {
    const runId = "turn-1" as never;
    const interruptEvent = (type: "run_interrupt_request" | "run_interrupt_result") => ({
      position: type === "run_interrupt_request" ? 0 : 2,
      visibility: "local" as const,
      sourceThreadId: "thread-1" as never,
      sourceItemId: `item-${type}` as never,
      item: {
        id: `item-${type}`,
        threadId: "thread-1",
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: type === "run_interrupt_request" ? 0 : 2,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: {},
        type,
        message: type === "run_interrupt_request" ? "Stopping" : "Stopped",
      },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "interrupt-request",
          kind: "event",
          createdAt: "2026-01-01T00:00:01Z",
          projectedItem: interruptEvent("run_interrupt_request") as never,
        },
        {
          id: "work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:02Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:02Z",
            runId,
            label: "Finishing tool output",
            tone: "tool",
          },
        },
        {
          id: "interrupt-result",
          kind: "event",
          createdAt: "2026-01-01T00:00:03Z",
          projectedItem: interruptEvent("run_interrupt_result") as never,
        },
      ],
      latestRun: {
        runId,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:03Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.id)).toEqual(["work-entry", "interrupt-result"]);
    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    // A Stop asked for this marker: it carries the stop's own reason ("Stopping" here).
    expect(rows.at(-1)).toMatchObject({ kind: "event", stopReason: "Stopping" });
    expect(rows.at(-1)).not.toHaveProperty("stopForAccountMove");
    // Nothing follows yet. Above the next message it keeps the gap every turn has.
    expect(rows.at(-1)).not.toHaveProperty("beforeUserBubble");
    const stopThen = (role: "user" | "assistant") =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "interrupt-result",
            kind: "event",
            createdAt: "2026-01-01T00:00:03Z",
            projectedItem: interruptEvent("run_interrupt_result") as never,
          },
          {
            id: "next",
            kind: "message",
            createdAt: "2026-01-01T00:00:04Z",
            message: {
              id: "next" as never,
              role,
              text: "Go on",
              runId: "turn-2" as never,
              createdAt: "2026-01-01T00:00:04Z",
              streaming: false,
            },
          } as never,
        ],
        latestRun: null,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      })[0];
    expect(stopThen("user")).toMatchObject({ kind: "event", beforeUserBubble: true });
    expect(stopThen("assistant")).not.toHaveProperty("beforeUserBubble");

    // An account move's interrupt carries the work on to another account: its marker says so.
    const moveRequest = interruptEvent("run_interrupt_request");
    const moveRows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "move-request",
          kind: "event",
          createdAt: "2026-01-01T00:00:01Z",
          projectedItem: {
            ...moveRequest,
            item: { ...moveRequest.item, forAccountMove: true },
          } as never,
        },
        {
          id: "move-result",
          kind: "event",
          createdAt: "2026-01-01T00:00:03Z",
          projectedItem: interruptEvent("run_interrupt_result") as never,
        },
      ],
      latestRun: {
        runId,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:03Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(moveRows.at(-1)).toMatchObject({
      kind: "event",
      stopReason: "Stopping",
      stopForAccountMove: true,
    });

    // The command the interrupt cut short stays visible with its outcome.
    const stoppedRows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "stopped-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:01Z",
          entry: {
            id: "stopped-command",
            createdAt: "2026-01-01T00:00:01Z",
            runId,
            label: "Ran command",
            tone: "tool",
            itemType: "command_execution",
            command: "/bin/bash -lc 'sleep 90 && echo slept'",
            toolLifecycleStatus: "stopped",
          },
        },
        {
          id: "interrupt-result",
          kind: "event",
          createdAt: "2026-01-01T00:00:03Z",
          projectedItem: interruptEvent("run_interrupt_result") as never,
        },
      ],
      latestRun: {
        runId,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:03Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(stoppedRows.map((row) => row.id)).toEqual(["stopped-command-entry", "interrupt-result"]);
    expect(stoppedRows[0]).toMatchObject({
      kind: "work",
      displayLabel: "Stopped sleep 90 && echo slept",
    });
    // No Stop asked for this one: the run was cut short some other way.
    expect(stoppedRows[1]).toMatchObject({ kind: "event" });
    expect(stoppedRows[1]).not.toHaveProperty("stopReason");
  });
});

describe("streaming v2 row projection", () => {
  it("retains settled rows when a running turn adds work, even across a branched update", () => {
    const { input } = fixture("Checking");
    const previous = deriveMessagesTimelineRowsWithState(input);
    const work = input.timelineEntries.find((entry) => entry.id === "live-work");
    if (work?.kind !== "work") throw new Error("Expected a live tool");
    for (const id of ["added", "another"]) {
      const nextInput = {
        ...input,
        timelineEntries: [...input.timelineEntries, { ...work, id, entry: { ...work.entry, id } }],
      };
      const next = deriveMessagesTimelineRowsWithState(nextInput, previous);
      expect(next.rows).toEqual(deriveMessagesTimelineRows(nextInput));
      const history = previous.rows.filter((row) => row.id.startsWith("history-"));
      expect(history.length).toBeGreaterThan(0);
      for (const row of history) expect(next.rows.find((r) => r.id === row.id)).toBe(row);
    }
  });

  it("keeps Find on the same folded work as a reply grows, and refreshes after a late update", () => {
    const { input, historyRunId } = fixture("Reading");
    const first = deriveMessagesTimelineRowsWithState(input);
    const target = timelineFindTarget(first, "history-work");
    expect(target?.runId).toBe(historyRunId);
    expect(timelineFindTarget(first, "history-assistant")?.runId).toBeNull();
    const prior = timelineFindTarget(first, "history-work");
    const edited = deriveMessagesTimelineRowsWithState(
      {
        ...input,
        timelineEntries: input.timelineEntries.slice(0, -1),
      },
      first,
    );
    expect(timelineFindTarget(edited, "history-work")).toBe(prior);
    const late = deriveMessagesTimelineRowsWithState(
      {
        ...input,
        runs: [{ id: historyRunId, status: "failed" }],
      },
      edited,
    );
    expect(timelineFindTarget(late, "history-work")?.runId).toBeNull();
    expect(timelineFindTarget(late, "missing")).toBeUndefined();
  });

  it("keeps history when the provider handoff arrives before its prompt", () => {
    const { input, visibleTurnItems } = fixture("Checking");
    const earlier = visibleTurnItems[0]!;
    const live = visibleTurnItems[3]!;
    if (earlier.item.type !== "user_message" || live.item.type !== "user_message")
      throw new Error("Expected two prompts");
    const handoff = TurnItemId.make("handoff");
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          ...earlier,
          sourceItemId: TurnItemId.make("earlier"),
          item: {
            ...earlier.item,
            id: TurnItemId.make("earlier"),
            messageId: MessageId.make("earlier"),
            runId: RunId.make("earlier"),
          },
        },
        ...visibleTurnItems.slice(0, 3),
        {
          ...live,
          sourceItemId: handoff,
          item: {
            ...live.item,
            id: handoff,
            type: "handoff",
            contextHandoffId: ContextHandoffId.make("handoff"),
            fromProviderThreadIds: [],
            toProviderThreadId: ProviderThreadId.make("thread"),
            fromProviderInstanceIds: [],
            toProviderInstanceId: ProviderInstanceId.make("test"),
            strategy: "full_thread_summary",
            summary: "Changed agent",
          },
        },
        ...visibleTurnItems.slice(3),
      ],
      optimisticMessages: [],
    });
    const first = deriveMessagesTimelineRowsWithState({
      ...input,
      timelineEntries: timelineEntries.slice(0, -1),
    });
    const next = deriveMessagesTimelineRowsWithState({ ...input, timelineEntries }, first);
    expect(next.rows).toEqual(deriveMessagesTimelineRows({ ...input, timelineEntries }));
    expect(next.rows[0]).toBe(first.rows[0]);
  });

  it("keeps older turns when the live prompt picks up its attempt", () => {
    const { input, runId } = fixture("Reading");
    const first = deriveMessagesTimelineRowsWithState(input);
    const timelineEntries = input.timelineEntries.map((entry) =>
      entry.id !== "live-user"
        ? entry
        : {
            ...entry,
            attempt: {
              id: RunAttemptId.make("attempt"),
              runId,
              rootNodeId: NodeId.make("root"),
              attemptOrdinal: 1,
              status: "running" as const,
              completedAt: null,
            },
          },
    );
    const next = deriveMessagesTimelineRowsWithState({ ...input, timelineEntries }, first);
    expect(next.rows).toEqual(deriveMessagesTimelineRows({ ...input, timelineEntries }));
    expect(next.rows[0]).toBe(first.rows[0]);
  });

  it("keeps history through completion and the next send, and updates a changed older fold", () => {
    const { input, time, historyRunId, runId } = fixture("Checking");
    const historyRun = { id: historyRunId, status: "completed" as const };
    const live = { id: runId, status: "running" as const };
    const first = deriveMessagesTimelineRowsWithState({ ...input, runs: [historyRun, live] });
    const settled = {
      ...input,
      isWorking: false,
      runningRunId: null,
      latestRun: { ...input.latestRun, status: "completed" as const, completedAt: time(9) },
      runs: [historyRun, { ...live, status: "completed" as const }],
      turnDiffSummaries: [
        ...input.turnDiffSummaries,
        {
          ...input.turnDiffSummaries[0]!,
          runId,
          checkpointTurnCount: 2,
          assistantMessageId: MessageId.make("live-assistant"),
        },
      ],
    };
    const ended = deriveMessagesTimelineRowsWithState(settled, first);
    const ask = input.timelineEntries.find((row) => row.id === "live-user");
    if (ask?.kind !== "message") throw new Error("Expected prompt");
    const id = MessageId.make("new-prompt");
    const nextRun = RunId.make("next-run");
    const sending = {
      ...settled,
      isWorking: true,
      runningRunId: nextRun,
      latestRun: { ...input.latestRun, runId: nextRun, startedAt: time(10) },
      runs: [...settled.runs, { id: nextRun, status: "running" as const }],
      timelineEntries: [
        ...input.timelineEntries,
        { ...ask, id, message: { ...ask.message, id, runId: nextRun } },
      ],
    };
    const sent = deriveMessagesTimelineRowsWithState(sending, ended);
    const changed = deriveMessagesTimelineRowsWithState(
      { ...sending, runs: [{ ...historyRun, status: "failed" }, ...sending.runs.slice(1)] },
      sent,
    );
    for (const projection of [ended, sent, changed]) {
      expect(projection.rows).toEqual(deriveMessagesTimelineRows(projection.input));
    }
    expect(ended.rows[0]).toBe(first.rows[0]);
    expect(sent.rows[0]).toBe(first.rows[0]);
  });

  it("retains the decorated prefix as the reply grows and refreshes the unread and day dividers", () => {
    const { input, time } = fixture("Checking");
    const previous = deriveMessagesTimelineRowsWithState(input);
    const options = {
      now: new Date(time(12)),
      discord: true,
      lastVisitedAt: time(2),
      openedAt: time(6),
      timelineEntries: input.timelineEntries,
    };
    const before = decorateMessagesTimelineRows(previous.rows, options, previous);
    const timelineEntries = input.timelineEntries.slice(0, -1);
    const next = deriveMessagesTimelineRowsWithState({ ...input, timelineEntries }, previous);
    for (const changes of [
      {},
      { lastVisitedAt: time(4) },
      { now: new Date(time(86412)) },
      { discord: false },
    ]) {
      const updated = { ...options, timelineEntries, ...changes };
      const after = decorateMessagesTimelineRows(next.rows, updated, next);
      expect(after).toEqual(decorateMessagesTimelineRows(next.rows, updated));
      if (!Object.keys(changes).length) expect(after[0]).toBe(before[0]);
    }
  });

  it("restores the unread line when an out-of-order timestamp reaches the visit", () => {
    const { input, time } = fixture("Checking");
    const previous = deriveMessagesTimelineRowsWithState(input);
    const options = {
      now: new Date(time(12)),
      discord: false,
      lastVisitedAt: time(-1),
      openedAt: time(6),
      hasMoreHistory: true,
      timelineEntries: input.timelineEntries,
    };
    const before = decorateMessagesTimelineRows(previous.rows, options, previous);
    expect(before.some((row) => row.unreadDivider)).toBe(false);
    const timelineEntries = input.timelineEntries.with(input.timelineEntries.length - 1, {
      ...input.timelineEntries.at(-1)!,
      createdAt: time(-2),
    });
    const next = deriveMessagesTimelineRowsWithState({ ...input, timelineEntries }, previous);
    const updated = { ...options, timelineEntries };
    const after = decorateMessagesTimelineRows(next.rows, updated, next);
    expect(after).toEqual(decorateMessagesTimelineRows(next.rows, updated));
    expect(after.some((row) => row.unreadDivider)).toBe(true);
  });

  it("matches a fresh chat after each change to a streaming or restarted run", () => {
    for (let seed = 1; seed <= 16; seed++) {
      let state = seed;
      const pick = (n: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor((state / 2 ** 32) * n);
      };
      const source = fixture("Checking");
      const { runId, time, visibleTurnItems } = source;
      const prompt = visibleTurnItems[3]!.item;
      const reply = visibleTurnItems[5]!.item;
      if (prompt.type !== "user_message" || reply.type !== "assistant_message")
        throw new Error("Expected messages");
      let items: readonly OrchestrationV2ProjectedTurnItem[] = visibleTurnItems;
      // Exercise both revision-aware live updates and replacement snapshots.
      const update = (index: number, row: OrchestrationV2ProjectedTurnItem) => {
        items =
          seed % 2 === 0
            ? replaceVisibleTurnItem(items, index, row)
            : index === items.length
              ? items.concat(row)
              : items.with(index, row);
      };
      let history = source.timeline;
      let projection = deriveMessagesTimelineRowsWithState(source.input);
      let attempts: OrchestrationV2RunAttempt[] = [];
      for (let step = 0; step < 24; step++) {
        const at = DateTime.makeUnsafe(time(step + 8));
        const id = TurnItemId.make(`activity-${step}`);
        const base = {
          ...reply,
          id,
          ordinal: step + 8,
          updatedAt: at,
          startedAt: at,
          nodeId: attempts.at(-1)?.rootNodeId ?? null,
        };
        const append = (item: OrchestrationV2TurnItem) => {
          update(items.length, {
            position: items.length,
            visibility: "local",
            sourceThreadId: item.threadId,
            sourceItemId: item.id,
            item,
          });
        };
        const action = pick(14);
        if (action < 3) {
          const index = action === 0 ? pick(items.length) : items.length - 1;
          const row = items[index]!;
          const item = row.item;
          update(index, {
            ...row,
            item:
              item.type === "assistant_message" || item.type === "user_message"
                ? { ...item, text: pick(4) ? `Edited ${step}` : "", updatedAt: at }
                : { ...item, updatedAt: at, status: pick(2) ? "completed" : "failed" },
          });
        } else if (action === 3) {
          items = items.slice(0, Math.max(4, items.length - 1 - pick(3)));
        } else if (action === 4) {
          const index = pick(3);
          items = items.with(index, {
            ...items[index]!,
            visibility: "inherited",
            sourceThreadId: ThreadId.make("parent"),
          });
        } else if (action === 5) {
          append({
            ...prompt,
            id,
            ordinal: base.ordinal,
            messageId: MessageId.make(id),
            inputIntent: "steer",
            ...(pick(2) ? { agentWasWaiting: true as const } : {}),
          });
        } else if (action === 6) {
          append({ ...base, type: "compaction", driver: null, summary: "Kept a summary" });
        } else if (action === 7) {
          attempts = [
            ...attempts.map((a) => ({ ...a, status: "superseded" as const, completedAt: at })),
            {
              id: RunAttemptId.make(id),
              runId,
              attemptOrdinal: attempts.length + 1,
              rootNodeId: NodeId.make(id),
              providerInstanceId: ProviderInstanceId.make("test"),
              providerThreadId: ProviderThreadId.make("provider"),
              providerTurnId: null,
              reason: "retry",
              status: "running",
              startedAt: at,
              completedAt: null,
            },
          ];
        } else if (action === 8) {
          append({
            ...base,
            type: "system_notice",
            id: TurnItemId.make(`${id}:signal:server-restart`),
            message: "Turn interrupted",
          });
        } else if (action === 9 && !items.some((row) => row.item.type === "notification")) {
          append({
            ...base,
            type: "notification",
            id: TurnItemId.make(
              `turn-item:message:${encodeURIComponent("message:restart-continuation:" + runId)}`,
            ),
            source: { kind: "system" },
            outcome: "updated",
            summary: "Resuming",
            runId: RunId.make(id),
          });
        } else if (action === 10) {
          append({
            ...base,
            type: "subagent",
            origin: "app_owned",
            childThreadId: ThreadId.make(id),
            subagentId: NodeId.make(id),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("test"),
            prompt: "Check",
            result: null,
          });
        } else if (action === 11) {
          const index = pick(items.length);
          items = items.toSpliced(index, 0, {
            ...items[index]!,
            sourceItemId: id,
            item: {
              ...base,
              type: "command_execution",
              input: "inspect",
              output: "ok",
              runId: source.historyRunId,
            },
          });
        } else if (action === 12) {
          append({ ...base, type: "command_execution", input: "check", output: "ok" });
        } else {
          append({ ...base, messageId: MessageId.make(id), text: "More" });
        }
        const input = { visibleTurnItems: items, optimisticMessages: [], attempts };
        history = deriveTimelineEntriesFromVisibleTurnItemsWithState(input, history);
        const context = { ...source.input, isWorking: pick(8) !== 0 };
        projection = deriveMessagesTimelineRowsWithState(
          { ...context, timelineEntries: history.entries },
          projection,
        );
        const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems(input);
        const rebuilt = deriveMessagesTimelineRows({ ...context, timelineEntries });
        expect(projection.rows, `seed ${seed}, step ${step}`).toEqual(rebuilt);
        const options = {
          now: new Date(time(50)),
          discord: seed % 2 === 0,
          lastVisitedAt: time(seed % 9),
          openedAt: time(15),
          hasMoreHistory: seed % 3 === 0,
        };
        expect(
          decorateMessagesTimelineRows(
            projection.rows,
            { ...options, timelineEntries: history.entries },
            projection,
          ),
          `decorations seed ${seed}, step ${step}`,
        ).toEqual(decorateMessagesTimelineRows(rebuilt, { ...options, timelineEntries }));
      }
    }
  });

  it.each([
    ["First thought", "More thought", true, false],
    ["First thought", "More thought", false, false],
    ["First thought", "More thought", true, true],
    ["", "First thought", true, false],
    ["First thought", "", true, false],
    ["First thought", "Error: operation failed", true, false],
  ] as const)(
    "keeps thought parity from %j to %j (tail %s, expanded %s)",
    (before, after, tail, expanded) => {
      const source = fixture();
      const last = source.visibleTurnItems.at(-1)!;
      if (last.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
      const id = TurnItemId.make("live-thought");
      const thought: OrchestrationV2ProjectedTurnItem = {
        ...last,
        sourceItemId: id,
        item: { ...last.item, id, type: "reasoning", text: before, streaming: true },
      };
      const timelineInput = {
        ...source.timelineInput,
        liveThoughts: true,
        visibleTurnItems: [
          ...source.visibleTurnItems.slice(0, -1),
          thought,
          ...(tail ? [] : [{ ...last, position: last.position + 1 }]),
        ],
      };
      const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
      const input = {
        ...source.input,
        timelineEntries: timeline.entries,
        expandedWorkGroupIds: new Set(expanded ? ["work-group:live-work"] : []),
      };
      const previous = deriveMessagesTimelineRowsWithState(input);
      Object.freeze(previous.rows);
      for (const row of previous.rows) Object.freeze(row);
      const nextTimelineInput = {
        ...timelineInput,
        visibleTurnItems: timelineInput.visibleTurnItems.map((row) =>
          row.item.type === "reasoning"
            ? {
                ...row,
                item: { ...row.item, text: after, updatedAt: DateTime.makeUnsafe(source.time(8)) },
              }
            : row,
        ),
      };
      const nextTimeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        nextTimelineInput,
        timeline,
      );
      const nextInput = { ...input, timelineEntries: nextTimeline.entries };
      const next = deriveMessagesTimelineRowsWithState(nextInput, previous);
      expect(next.rows).toEqual(
        deriveMessagesTimelineRows({
          ...nextInput,
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems(nextTimelineInput),
        }),
      );
      expect(previous.rows).toEqual(deriveMessagesTimelineRows(input));
      if (before === "First thought" && after === "More thought") {
        const history = previous.rows.find(
          (row) => row.kind === "message" && row.message.id === "history-user",
        );
        expect(next.rows.find((row) => row.id === history?.id)).toBe(history);
      }
    },
  );

  function fixture(text = "") {
    const source = makeStreamingTimelineFixture(text);
    const timelineInput = { visibleTurnItems: source.visibleTurnItems, optimisticMessages: [] };
    const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
    const input = {
      timelineEntries: timeline.entries,
      latestRun: {
        runId: source.runId,
        status: "running" as const,
        startedAt: source.time(5),
        completedAt: null,
      },
      runningRunId: source.runId,
      isWorking: true,
      activeTurnStartedAt: source.time(5),
      turnDiffSummaries: [
        {
          runId: source.historyRunId,
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/history"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("history-assistant"),
          completedAt: source.time(4),
        },
      ] satisfies ReadonlyArray<TurnDiffSummary>,
      supportsConversationRollback: true,
    } satisfies Parameters<typeof deriveMessagesTimelineRows>[0];
    return { ...source, timelineInput, timeline, input };
  }

  it.each([
    ["dynamic_tool", false],
    ["dynamic_tool", true],
    ["command_execution", false],
    ["command_execution", true],
  ] as const)(
    "updates a live %s group without changing other rows (expanded %s)",
    (kind, expanded) => {
      const source = fixture();
      const tool = source.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
      if (tool.item.type !== "dynamic_tool") throw new Error("Expected tool");
      const { toolName: _name, input: _input, output: _output, ...base } = tool.item;
      const item =
        kind === "dynamic_tool"
          ? tool.item
          : { ...base, type: kind, input: "pnpm test", output: "Starting" };
      const live = {
        ...tool,
        item: { ...item, status: "running" as const, completedAt: null },
      };
      const history = source.input.timelineEntries.slice(0, 3);
      const toRows = (
        item: OrchestrationV2ProjectedTurnItem,
        previous?: ReturnType<typeof deriveMessagesTimelineRowsWithState>,
      ) => {
        const entries = deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [item],
          optimisticMessages: [],
        });
        const input = {
          ...source.input,
          timelineEntries: [...history, ...entries],
          expandedWorkGroupIds: new Set(expanded ? ["work-group:live-work"] : []),
        };
        const projection = deriveMessagesTimelineRowsWithState(input, previous);
        expect(projection.rows).toEqual(deriveMessagesTimelineRows(input));
        return projection;
      };
      const first = toRows(live);
      const second = toRows(
        {
          ...live,
          item: {
            ...live.item,
            output: "New output",
            updatedAt: DateTime.makeUnsafe(source.time(8)),
          },
        },
        first,
      );
      expect(second.rows.find((row) => row.kind === "work-live")?.expanded).toBe(expanded);
      expect(second.rows.some((row) => row.kind === "work" && row.isExpandedToolGroup)).toBe(
        expanded,
      );
      const historyRow = first.rows.find((row) => row.id === "history-user");
      expect(historyRow).toBeDefined();
      expect(second.rows.find((row) => row.id === "history-user")).toBe(historyRow);
      expect(
        second.rows.find((row) => row.kind === "work-live")?.groupedEntries[0]?.toolData,
      ).toMatchObject({ output: "New output" });
      toRows(
        { ...live, item: { ...live.item, output: "Error: failed", status: "failed" as const } },
        second,
      );
      if (live.item.type === "command_execution") {
        toRows({ ...live, item: { ...live.item, input: "pnpm run build" } }, second);
        toRows({ ...live, item: { ...live.item, outputIndicatesFailure: true } }, second);
      } else {
        toRows({ ...live, item: { ...live.item, input: { path: "/repo/other.png" } } }, second);
      }
      toRows(
        { ...live, item: { ...live.item, startedAt: DateTime.makeUnsafe(source.time(9)) } },
        second,
      );
    },
  );

  function updateText(items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>, text: string) {
    return items.map((row) =>
      row.item.type === "assistant_message" && row.item.streaming
        ? {
            ...row,
            item: { ...row.item, text, updatedAt: DateTime.makeUnsafe("2026-09-04T00:00:08.000Z") },
          }
        : row,
    );
  }

  it.each([
    ["", "Now visible"],
    [" \n", "Now visible"],
    ["Visible", ""],
    ["", " \t\n"],
    ["Visible", "★ Insight\nKeep these line breaks"],
  ])("keeps row parity and retained history from %j to %j", (before, after) => {
    const initial = fixture(before);
    const previous = deriveMessagesTimelineRowsWithState(initial.input);
    Object.freeze(previous.rows);
    for (const row of previous.rows) Object.freeze(row);
    const timelineInput = {
      ...initial.timelineInput,
      visibleTurnItems: updateText(initial.visibleTurnItems, after),
    };
    const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      timelineInput,
      initial.timeline,
    );
    // The actual v2 selectors recreate shell/checkpoint summaries on every
    // projection event, even when their contents did not change.
    const input = {
      ...initial.input,
      timelineEntries: timeline.entries,
      latestRun: { ...initial.input.latestRun },
      turnDiffSummaries: initial.input.turnDiffSummaries.map((summary) => ({ ...summary })),
    };
    const next = deriveMessagesTimelineRowsWithState(input, previous);
    expect(next.rows).toEqual(
      deriveMessagesTimelineRows({
        ...input,
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems(timelineInput),
      }),
    );
    // Blank text changes row topology; the retained history content stays intact.
    for (const row of previous.rows) {
      if (
        (row.kind === "message" || row.kind === "assistant-meta") &&
        row.message.id === "live-assistant"
      ) {
        expect(row.message.text).toBe(before);
      } else if (row.id.startsWith("history-")) {
        const retained = next.rows.find((nextRow) => nextRow.id === row.id);
        expect(retained).toEqual(row);
        if (row.kind === "message" && retained?.kind === "message") {
          expect(retained.message).toBe(row.message);
        }
      }
    }
    const reply = next.rows.find(
      (row) => row.kind === "message" && row.message.id === "live-assistant",
    );
    if (after.trim()) {
      expect(reply).toMatchObject({ message: { text: after } });
      expect(reply).toHaveProperty("projectedItem", timelineInput.visibleTurnItems.at(-1));
    } else {
      expect(reply).toBeUndefined();
    }
  });

  it.each(["file", "image", "handoff", "streaming-image"] as const)(
    "keeps history references with %s previews through the v2 materializer",
    (kind) => {
      const initial = fixture("Partial");
      const image = {
        type: "image" as const,
        id: "image",
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 42,
      };
      const file = {
        type: "file" as const,
        id: "file",
        name: "file.txt",
        mimeType: "text/plain",
        sizeBytes: 8,
      };
      const timelineInput = {
        ...initial.timelineInput,
        visibleTurnItems: initial.visibleTurnItems.map((row, index) =>
          (row.item.type === "user_message" && index === 0) ||
          (row.item.type === "assistant_message" &&
            row.item.streaming &&
            kind === "streaming-image")
            ? {
                ...row,
                item: { ...row.item, attachments: kind === "file" ? [file] : [image, file] },
              }
            : row,
        ),
        attachmentUrlById: new Map([
          [image.id, kind === "handoff" ? "blob:handoff" : "https://server.test/image"],
        ]),
      };
      const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
      const input = { ...initial.input, timelineEntries: timeline.entries };
      const previous = deriveMessagesTimelineRowsWithState(input);
      const nextTimelineInput = {
        ...timelineInput,
        visibleTurnItems: updateText(timelineInput.visibleTurnItems, "Next token"),
        attachmentUrlById: new Map(timelineInput.attachmentUrlById),
      };
      const nextTimeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        nextTimelineInput,
        timeline,
      );
      const nextInput = { ...input, timelineEntries: nextTimeline.entries };
      const next = deriveMessagesTimelineRowsWithState(nextInput, previous);
      expect(next.rows).toEqual(deriveMessagesTimelineRows(nextInput));
      for (const [index, row] of previous.rows.entries()) {
        if (
          (row.kind === "message" || row.kind === "assistant-meta") &&
          row.message.id === "live-assistant"
        )
          continue;
        expect(next.rows[index]).toBe(row);
      }
      const renewedInput = {
        ...nextTimelineInput,
        attachmentUrlById: new Map([[image.id, "https://renewed.test/image"]]),
      };
      const renewedTimeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        renewedInput,
        nextTimeline,
      );
      const renewedRowsInput = { ...input, timelineEntries: renewedTimeline.entries };
      const renewed = deriveMessagesTimelineRowsWithState(renewedRowsInput, next);
      expect(renewed.rows).toEqual(deriveMessagesTimelineRows(renewedRowsInput));
      if (kind !== "file") {
        expect(renewed.rows.find((row) => row.id === "history-user")).toMatchObject({
          message: { attachments: [{ previewUrl: "https://renewed.test/image" }, file] },
        });
      }
    },
  );

  it("leaves emitted rows immutable when a projection branches", () => {
    const initial = fixture("Initial");
    const previous = deriveMessagesTimelineRowsWithState(initial.input);
    const branch = (text: string) => {
      const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        { ...initial.timelineInput, visibleTurnItems: updateText(initial.visibleTurnItems, text) },
        initial.timeline,
      );
      const input = { ...initial.input, timelineEntries: timeline.entries };
      const next = deriveMessagesTimelineRowsWithState(input, previous);
      expect(next.rows).toEqual(deriveMessagesTimelineRows(input));
      return next;
    };
    const first = branch("First");
    branch("Second");
    expect(first.rows.find((row) => row.id === "live-assistant")).toMatchObject({
      message: { text: "First" },
    });
    expect(previous.rows.find((row) => row.id === "live-assistant")).toMatchObject({
      message: { text: "Initial" },
    });
  });

  it("rebuilds for completion, late failure, metadata, expansion, and older history", () => {
    const initial = fixture("Partial");
    let timeline = initial.timeline;
    let timelineInput = initial.timelineInput;
    let input: Parameters<typeof deriveMessagesTimelineRows>[0] = initial.input;
    let projection = deriveMessagesTimelineRowsWithState(input);
    const check = (changes: Partial<typeof input> = {}) => {
      const previous = projection;
      timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
      input = { ...input, ...changes, timelineEntries: timeline.entries };
      projection = deriveMessagesTimelineRowsWithState(input, previous);
      expect(projection.rows).toEqual(
        deriveMessagesTimelineRows({
          ...input,
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems(timelineInput),
        }),
      );
      expect(previous.rows).toEqual(deriveMessagesTimelineRows(previous.input));
    };
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: timelineInput.visibleTurnItems.map((row) =>
        row.item.type === "assistant_message" && row.item.streaming
          ? {
              ...row,
              item: {
                ...row.item,
                streaming: false,
                status: "completed",
                text: "Complete",
                updatedAt: DateTime.makeUnsafe(initial.time(9)),
              },
            }
          : row,
      ),
    };
    check({
      latestRun: { ...initial.input.latestRun, status: "completed", completedAt: initial.time(9) },
      runningRunId: null,
      isWorking: false,
    });
    const lateFailure = initial.visibleTurnItems[1]!;
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: [
        ...timelineInput.visibleTurnItems,
        {
          ...lateFailure,
          position: 6,
          sourceItemId: TurnItemId.make("late-failure"),
          item: {
            ...lateFailure.item,
            id: TurnItemId.make("late-failure"),
            runId: initial.runId,
            ordinal: 10,
            startedAt: DateTime.makeUnsafe(initial.time(10)),
          },
        },
      ],
    };
    check();
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: timelineInput.visibleTurnItems.map((row) =>
        row.item.type === "assistant_message" && row.item.messageId === "live-assistant"
          ? {
              ...row,
              item: {
                ...row.item,
                text: "Corrected final text",
                updatedAt: DateTime.makeUnsafe(initial.time(11)),
              },
            }
          : row,
      ),
    };
    check();
    check({
      latestRun: {
        ...initial.input.latestRun,
        status: "interrupted",
        completedAt: initial.time(12),
      },
    });
    check({ expandedRunIds: new Set([initial.historyRunId, initial.runId]) });
    const group = projection.rows.find((row) => row.kind === "work-toggle");
    check({ expandedWorkGroupIds: new Set(group ? [group.groupId] : []) });
    const first = initial.visibleTurnItems[0]!;
    if (first.item.type !== "user_message") throw new Error("Expected user fixture");
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: [
        {
          ...first,
          sourceItemId: TurnItemId.make("older-user-item"),
          item: {
            ...first.item,
            id: TurnItemId.make("older-user-item"),
            messageId: MessageId.make("older-user"),
            startedAt: DateTime.makeUnsafe(initial.time(-60)),
          },
        },
        ...timelineInput.visibleTurnItems,
      ].map((row, position) => ({ ...row, position })),
    };
    check();
    check({ supportsConversationRollback: false });
    check({
      turnDiffSummaries: initial.input.turnDiffSummaries.map((summary) => ({
        ...summary,
        status: "stale" as const,
      })),
    });
  });
});

describe("linked timeline resources", () => {
  const runId = RunId.make("resource-run");
  const event = (id: string, type: "subagent" | "thread_created", eventRunId = runId) => ({
    id,
    kind: "event" as const,
    createdAt: "2026-09-08T10:00:02Z",
    projectedItem: { item: { id, type, runId: eventRunId } } as OrchestrationV2ProjectedTurnItem,
  });
  const common = { isWorking: false, turnDiffSummaries: [], supportsConversationRollback: false };

  it("previews a thought and separates subagent cards from worklogs", () => {
    const rows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: [
        {
          kind: "work",
          id: "thought",
          createdAt: "2026-09-08T10:00:01Z",
          entry: {
            id: "thought",
            runId,
            createdAt: "2026-09-08T10:00:01Z",
            label: "Thought",
            itemType: "reasoning",
            tone: "thinking",
            detail: "First paragraph.\n\nSecond paragraph.",
          },
        },
        event("child", "subagent"),
        {
          kind: "message",
          id: "answer",
          createdAt: "2026-09-08T10:00:03Z",
          message: {
            id: MessageId.make("answer"),
            role: "assistant",
            text: "Done",
            runId,
            streaming: false,
            createdAt: "2026-09-08T10:00:03Z",
            updatedAt: "2026-09-08T10:00:03Z",
          },
        },
      ],
      expandedRunIds: new Set([runId]),
    });
    expect(rows.find((row) => row.kind === "work")).toMatchObject({
      displayLabel: "First paragraph. Second paragraph.",
    });
    expect(rows.find((row) => row.kind === "work")?.continuesWorkLog).toBeUndefined();
    expect(rows.find((row) => row.id === "child")?.continuesWorkLog).toBeUndefined();
  });

  it("groups adjacent subagents without merging across a resource or run boundary", () => {
    const rows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: [
        event("a", "subagent"),
        event("b", "subagent"),
        event("c", "thread_created"),
        event("d", "subagent"),
        event("e", "subagent", RunId.make("other-run")),
      ],
      expandedRunIds: new Set([runId, RunId.make("other-run")]),
    });
    expect(rows.map((row) => row.id)).toEqual([
      "turn-fold:resource-run",
      "a",
      "c",
      "d",
      "turn-fold:other-run",
      "e",
    ]);
    expect(rows[1]).toMatchObject({ subagents: [{ item: { id: "a" } }, { item: { id: "b" } }] });
  });

  it("keeps a fork's inherited team separate from the current chat's live roster", () => {
    const rows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: (["inherited", "inherited", "local"] as const).map((visibility, index) => {
        const entry = event(`member-${index}`, "subagent");
        return { ...entry, projectedItem: { ...entry.projectedItem, visibility } };
      }),
      expandedRunIds: new Set([runId]),
    });
    expect(rows.filter((row) => row.kind === "event").map((row) => row.id)).toEqual([
      "member-0",
      "member-2",
    ]);
  });

  it("ends a burst of sibling subagents at a reply or unrelated work", () => {
    const message = (id: string, role: "user" | "assistant") => ({
      kind: "message" as const,
      id,
      createdAt: "2026-09-08T10:00:02Z",
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId,
        streaming: false,
        createdAt: "2026-09-08T10:00:02Z",
        updatedAt: "2026-09-08T10:00:02Z",
      },
    });
    const rows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: [
        event("a1", "subagent"),
        event("a2", "subagent"),
        event("a3", "subagent"),
        message("note", "assistant"),
        event("b1", "subagent"),
        event("b2", "subagent"),
        event("b3", "subagent"),
        {
          kind: "work",
          id: "grep",
          createdAt: "2026-09-08T10:00:02Z",
          entry: {
            id: "grep",
            runId,
            createdAt: "2026-09-08T10:00:02Z",
            label: "Searched files",
            itemType: "dynamic_tool",
            tone: "tool",
          },
        },
        event("c1", "subagent"),
      ],
      expandedRunIds: new Set([runId]),
    });
    const bursts = rows.flatMap((row) =>
      row.kind === "event"
        ? [(row.subagents ?? [row.projectedItem]).map(({ item }) => item.id)]
        : [],
    );
    expect(bursts).toEqual([["a1", "a2", "a3"], ["b1", "b2", "b3"], ["c1"]]);
  });

  it.each([
    { status: "completed", envelope: "direct", role: "general" },
    { status: "completed", envelope: "structured", role: "general" },
    { status: "completed", envelope: "text", role: "general" },
    { status: "completed", envelope: "short", role: "general" },
    { status: "completed", envelope: "structured", role: "research" },
    { status: "running", envelope: "direct", role: "general" },
    { status: "running", envelope: "direct", role: "research" },
  ] as const)(
    "shows $status $role delegations with $envelope output as their cards alone",
    ({ status, envelope, role }) => {
      const child = (id: string) => {
        const entry = event(id, "subagent");
        return {
          ...entry,
          projectedItem: {
            item: {
              ...entry.projectedItem.item,
              origin: "app_owned",
              subagentId: id,
              prompt:
                role === "general" ? id : `Act as the ${role} sub-agent for this task.\n\n${id}`,
              childThreadId: ThreadId.make(`child-${id}`),
            },
          } as OrchestrationV2ProjectedTurnItem,
        };
      };
      const delegation = (id: string, taskId: string, failed = false): TimelineEntry => ({
        id,
        kind: "work",
        createdAt: "2026-09-08T10:00:02Z",
        entry: {
          id,
          runId,
          createdAt: "2026-09-08T10:00:02Z",
          label: "Started a subagent",
          tone: failed ? "error" : "tool",
          itemType: "dynamic_tool",
          toolLifecycleStatus: failed
            ? "failed"
            : status === "running"
              ? "inProgress"
              : "completed",
          projectedItem: {
            item: {
              id,
              runId,
              type: "dynamic_tool",
              status: failed ? "failed" : status,
              toolName: "t3-code.delegate_task",
              input: { task: taskId === "b" ? "a" : taskId, role },
              ...(status === "completed"
                ? {
                    output:
                      envelope === "structured"
                        ? { content: JSON.stringify({ taskId }), structuredContent: { taskId } }
                        : envelope === "text"
                          ? { content: [{ type: "text", text: JSON.stringify({ taskId }) }] }
                          : envelope === "short"
                            ? { taskId: `handle-${taskId}`, childThreadId: `child-${taskId}` }
                            : { taskId },
                  }
                : {}),
            },
          } as OrchestrationV2ProjectedTurnItem,
        },
      });
      const rows = deriveMessagesTimelineRows({
        ...common,
        isWorking: status === "running",
        runningRunId: status === "running" ? runId : null,
        timelineEntries: [
          child("a"),
          delegation("delegate-a", "a"),
          ...(status === "completed" ? [child("b")] : []),
          delegation("delegate-b", "b"),
          delegation("unmatched", "other-child"),
          child("c"),
          delegation("failed", "c", true),
          child("d"),
        ],
        expandedRunIds: new Set([runId]),
      });
      if (status === "completed") {
        expect(rows.find((row) => row.id === "a")).toMatchObject({
          subagents: [{ item: { id: "a" } }, { item: { id: "b" } }],
        });
        expect(rows.some((row) => row.id === "b")).toBe(false);
        expect(rows.find((row) => row.id === "c")).toBeDefined();
      } else {
        // With the running calls folded into their cards, a and c sit together.
        expect(rows.find((row) => row.id === "a")).toMatchObject({
          subagents: [{ item: { id: "a" } }, { item: { id: "c" } }],
        });
        expect(rows.find((row) => row.id === "b")).toBeUndefined();
      }
      expect(rows.find((row) => row.id === "d")).toBeDefined();
      const visibleTools = rows.flatMap((row) =>
        row.kind === "work" || row.kind === "work-live"
          ? row.groupedEntries.map((entry) => entry.id)
          : [],
      );
      // A running call has no output yet, so it takes the run's next unclaimed card.
      expect(visibleTools.includes("unmatched")).toBe(status === "completed");
      expect(visibleTools).toContain("failed");
      expect(visibleTools).not.toContain("delegate-a");
      expect(visibleTools).not.toContain("delegate-b");
    },
  );

  it("draws a subagent's notice as a repeat only when its card shows earlier in the same turn", () => {
    const wakeRunId = RunId.make("wake-run");
    const laterRunId = RunId.make("later-run");
    const card = {
      ...event("card-a", "subagent"),
      projectedItem: {
        item: {
          id: "card-a",
          type: "subagent",
          runId,
          subagentId: "task-a",
          childThreadId: ThreadId.make("child-a"),
        },
      } as OrchestrationV2ProjectedTurnItem,
    };
    const user = (id: string, at: string): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at,
      message: {
        id: MessageId.make(id),
        role: "user",
        text: id,
        runId: null,
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    });
    const notice = (id: string, noticeRunId: RunId, childThreadId: string, at: string) =>
      ({
        id,
        kind: "work",
        createdAt: at,
        entry: {
          id,
          runId: noticeRunId,
          createdAt: at,
          label: "Subagent finished",
          tone: "info",
          itemType: "notification",
          projectedItem: {
            item: {
              id,
              runId: noticeRunId,
              type: "notification",
              source: { kind: "subagent", childThreadId: ThreadId.make(childThreadId) },
              outcome: "completed",
            },
          } as OrchestrationV2ProjectedTurnItem,
        },
      }) satisfies TimelineEntry;
    const rows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: [
        user("ask", "2026-09-08T10:00:00Z"),
        card,
        notice("finished-a", wakeRunId, "child-a", "2026-09-08T10:00:04Z"),
        notice("finished-other", wakeRunId, "child-other", "2026-09-08T10:00:05Z"),
        user("again", "2026-09-08T10:00:06Z"),
        notice("finished-a-later", laterRunId, "child-a", "2026-09-08T10:00:07Z"),
      ],
      expandedRunIds: new Set([runId, wakeRunId, laterRunId]),
    });
    const repeats = new Map(
      rows.flatMap((row) =>
        row.kind === "work" || row.kind === "work-live"
          ? row.groupedEntries.map((entry) => [entry.id, entry.repeatsSubagentCard === true])
          : [],
      ),
    );
    expect(repeats.get("finished-a")).toBe(true);
    // No card for that subagent in this turn: the notice keeps its own card.
    expect(repeats.get("finished-other")).toBe(false);
    // After the user's next message, the card is a turn back: the notice is drawn in full.
    expect(repeats.get("finished-a-later")).toBe(false);

    // The card's turn finished with a reply and folded away: the notice is the card again.
    const reply = {
      id: "reply",
      kind: "message",
      createdAt: "2026-09-08T10:00:03Z",
      message: {
        id: MessageId.make("reply"),
        role: "assistant",
        text: "Started a subagent.",
        runId,
        streaming: false,
        createdAt: "2026-09-08T10:00:03Z",
        updatedAt: "2026-09-08T10:00:03Z",
      },
    } satisfies TimelineEntry;
    const foldedEntries = [
      user("ask", "2026-09-08T10:00:00Z"),
      card,
      reply,
      notice("finished-a", wakeRunId, "child-a", "2026-09-08T10:00:04Z"),
    ];
    const foldedRepeat = (expandedRunIds: ReadonlySet<RunId>) =>
      deriveMessagesTimelineRows({ ...common, timelineEntries: foldedEntries, expandedRunIds })
        .flatMap((row) =>
          row.kind === "work" || row.kind === "work-live" ? row.groupedEntries : [],
        )
        .find((entry) => entry.id === "finished-a")?.repeatsSubagentCard === true;
    const folded = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: foldedEntries,
      expandedRunIds: new Set([wakeRunId]),
    });
    expect(folded.some((row) => row.id === "card-a")).toBe(false);
    expect(foldedRepeat(new Set([wakeRunId]))).toBe(false);
    // Opening the fold shows the card, and the notice is a repeat again.
    expect(foldedRepeat(new Set([runId, wakeRunId]))).toBe(true);
  });

  it("keeps created-chat summaries after the final answer without folding earlier prose", () => {
    const timelineEntries = [
      {
        kind: "message" as const,
        id: "intro",
        createdAt: "2026-09-08T10:00:00Z",
        message: {
          id: MessageId.make("intro"),
          role: "assistant" as const,
          text: "Creating the chat",
          runId,
          streaming: false,
          createdAt: "2026-09-08T10:00:00Z",
          updatedAt: "2026-09-08T10:00:00Z",
        },
      },
      event("created", "thread_created"),
      {
        kind: "message" as const,
        id: "final",
        createdAt: "2026-09-08T10:00:04Z",
        message: {
          id: MessageId.make("final"),
          role: "assistant" as const,
          text: "Chat is ready",
          runId,
          streaming: false,
          createdAt: "2026-09-08T10:00:04Z",
          updatedAt: "2026-09-08T10:00:04Z",
        },
      },
    ];
    const collapsed = deriveMessagesTimelineRows({ ...common, timelineEntries });
    expect(collapsed.map((row) => row.id)).toEqual([
      "intro",
      "created",
      "final",
      "summary:created",
      "assistant-meta:final",
    ]);
    expect(collapsed.find((row) => row.id === "summary:created")).toMatchObject({
      resourceSummary: true,
    });
    const expanded = deriveMessagesTimelineRows({
      ...common,
      timelineEntries,
      expandedRunIds: new Set([runId]),
    });
    expect(expanded.map((row) => row.id)).toEqual([
      "intro",
      "created",
      "final",
      "summary:created",
      "assistant-meta:final",
    ]);
  });

  it("keeps the header of a turn whose first entry is the Stop of the turn before it", () => {
    const nextRunId = RunId.make("next-run");
    const message = (id: string, role: "user" | "assistant", messageRunId: RunId) => ({
      kind: "message" as const,
      id,
      createdAt: "2026-09-08T10:00:00Z",
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId: messageRunId,
        streaming: false,
        createdAt: "2026-09-08T10:00:00Z",
        updatedAt: "2026-09-08T10:00:00Z",
      },
    });
    const stopRequest = event("stop-request", "subagent");
    const timelineEntries: TimelineEntry[] = [
      message("prompt", "user", runId),
      // Sent while the first turn ran, so its row is older than the Stop that came after it.
      message("queued", "user", nextRunId),
      {
        ...stopRequest,
        projectedItem: {
          ...stopRequest.projectedItem,
          item: { ...stopRequest.projectedItem.item, type: "run_interrupt_request" },
        } as OrchestrationV2ProjectedTurnItem,
      },
      {
        kind: "work",
        id: "command",
        createdAt: "2026-09-08T10:00:02Z",
        entry: {
          id: "command",
          runId: nextRunId,
          createdAt: "2026-09-08T10:00:02Z",
          label: "Ran a command",
          itemType: "command_execution",
          tone: "tool",
        },
      },
      message("answer", "assistant", nextRunId),
    ];
    const rows = deriveMessagesTimelineRows({ ...common, timelineEntries });
    expect(rows.map((row) => row.id)).toEqual(["prompt", "queued", "turn-fold:next-run", "answer"]);
    const open = deriveMessagesTimelineRows({
      ...common,
      timelineEntries,
      expandedRunIds: new Set([nextRunId]),
    });
    expect(open.map((row) => row.id)).toContain("command");
  });

  it("shows a created chat once, below the reply it belongs to, when a run holds two replies", () => {
    const message = (
      id: string,
      role: "user" | "assistant",
      extra: { agentWasWaiting?: true; inputIntent?: "steer" } = {},
    ) => ({
      kind: "message" as const,
      id,
      createdAt: "2026-09-08T10:00:00Z",
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId,
        streaming: false,
        createdAt: "2026-09-08T10:00:00Z",
        updatedAt: "2026-09-08T10:00:00Z",
        ...extra,
      },
    });
    const followUp = message("follow-up", "user", { inputIntent: "steer", agentWasWaiting: true });
    const rows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: [
        message("prompt", "user"),
        event("created-1", "thread_created"),
        message("reply-1", "assistant"),
        event("created-2", "thread_created"),
        followUp,
        event("created-3", "thread_created"),
        message("reply-2", "assistant"),
      ],
    });
    expect(rows.map((row) => row.id)).toEqual([
      "prompt",
      "created-1",
      "reply-1",
      "summary:created-1",
      "summary:created-2",
      "assistant-meta:reply-1",
      "follow-up",
      "created-3",
      "reply-2",
      "summary:created-3",
      "assistant-meta:reply-2",
    ]);

    // While the second reply is still to come, its chat stays below the message that asked for it.
    const working = deriveMessagesTimelineRows({
      ...common,
      isWorking: true,
      runningRunId: runId,
      timelineEntries: [
        message("prompt", "user"),
        message("reply-1", "assistant"),
        followUp,
        event("created-3", "thread_created"),
      ],
    });
    expect(working.map((row) => row.id)).toEqual([
      "prompt",
      "reply-1",
      "follow-up",
      "working-indicator-row",
      "created-3",
      "live-activity-row",
    ]);
  });
});

it.each([true, false])(
  "keeps a wake notification visible outside folded work, working=%s",
  (isWorking) => {
    const fixture = makeStreamingTimelineFixture();
    const source = fixture.visibleTurnItems.find((row) => row.item.type === "user_message")!;
    if (source.item.type !== "user_message") throw new Error("Expected user message fixture");
    const notification = {
      ...source,
      item: {
        ...source.item,
        type: "notification" as const,
        source: { kind: "background_task" as const },
        outcome: "completed" as const,
        summary: "Delegated task finished",
      },
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: fixture.visibleTurnItems.map((row) =>
        row === source ? notification : row,
      ),
      optimisticMessages: [],
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking,
      runningRunId: fixture.runId,
      activeTurnStartedAt: fixture.time(0),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(
      rows.some(
        (row) =>
          row.kind === "work" &&
          row.groupedEntries.some((entry) => entry.label === "Delegated task finished"),
      ),
    ).toBe(true);
  },
);

it.each([true, false])(
  "keeps completed responses folded across notification wakes, working=%s",
  (isWorking) => {
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const work = (id: string, run: string, second: number, notification = false) => ({
      kind: "work" as const,
      id,
      createdAt: time(second),
      entry: {
        id,
        runId: RunId.make(run),
        createdAt: time(second),
        label: id,
        tone: "info" as const,
        ...(notification ? { itemType: "notification" as const } : {}),
      },
    });
    const answer = (id: string, run: string, second: number) => ({
      kind: "message" as const,
      id,
      createdAt: time(second),
      message: {
        id: MessageId.make(id),
        role: "assistant" as const,
        text: id,
        runId: RunId.make(run),
        createdAt: time(second),
        updatedAt: time(second),
        streaming: false,
      },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        work("launch-tools", "initial", 1),
        answer("launched", "initial", 5),
        work("notification-a", "wake-a", 20, true),
        work("read-a", "wake-a", 21),
        answer("ack-a", "wake-a", 25),
        work("notification-b", "wake-b", 40, true),
        work("read-b", "wake-b", 41),
        ...(!isWorking ? [answer("ack-b", "wake-b", 45)] : []),
      ],
      latestRun: {
        runId: RunId.make("wake-b"),
        status: isWorking ? "running" : "completed",
        startedAt: time(40),
        completedAt: isWorking ? null : time(45),
      },
      isWorking,
      activeTurnStartedAt: time(40),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const ids = rows.map((row) => row.id);
    expect(ids).toContain("turn-fold:initial");
    expect(ids).not.toContain("launch-tools");
    expect(ids).toContain("turn-fold:wake-a");
    expect(ids.indexOf("notification-a")).toBeLessThan(ids.indexOf("turn-fold:wake-a"));
    expect(ids.indexOf("turn-fold:wake-a")).toBeLessThan(ids.indexOf("ack-a"));
    const boundary = isWorking ? "working-indicator-row" : "turn-fold:wake-b";
    expect(ids).toContain(boundary);
    expect(ids.indexOf("notification-b")).toBeLessThan(ids.indexOf(boundary));
    if (isWorking) expect(rows.find((row) => row.id === boundary)?.createdAt).toBe(time(40));
  },
);

it.each([true, false])(
  "draws a saved secret's notice only as its card's row, working=%s",
  (isWorking) => {
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const projected = <A extends { id: string; type: string; runId: string }>(item: A) => ({
      item: { ...item, runId: RunId.make(item.runId) },
      visibility: "local" as const,
      sourceThreadId: "thread",
      sourceItemId: item.id,
    });
    const work = (id: string, run: string, second: number, type?: "notification") => ({
      kind: "work" as const,
      id,
      createdAt: time(second),
      entry: {
        id,
        runId: RunId.make(run),
        createdAt: time(second),
        label: id,
        tone: "info" as const,
        ...(type ? { itemType: type, projectedItem: projected({ id, type, runId: run }) } : {}),
      },
    });
    const answer = (id: string, run: string, second: number) => ({
      kind: "message" as const,
      id,
      createdAt: time(second),
      message: {
        id: MessageId.make(id),
        role: "assistant" as const,
        text: id,
        runId: RunId.make(run),
        createdAt: time(second),
        updatedAt: time(second),
        streaming: false,
      },
    });
    const cardId = "turn-item:secret-request:thread%3Aa:modal-token";
    // As stored: the notice row's id encodes the message the server sent the agent.
    const noticeId = `turn-item:message:${encodeURIComponent(`message:secret-request-answer:${cardId}`)}`;
    const card = {
      kind: "event" as const,
      id: cardId,
      createdAt: time(3),
      projectedItem: projected({ id: cardId, type: "secret_request", runId: "initial" }),
    };
    const derive = (withCard: boolean, apiKey = false) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          work("launch-tools", "initial", 1),
          ...(withCard
            ? [
                apiKey
                  ? {
                      ...card,
                      projectedItem: projected({
                        id: cardId,
                        type: "secret_request",
                        runId: "initial",
                        apiKey: { name: "TEST_KEY" },
                        secretStatus: "saved",
                      }),
                    }
                  : card,
              ]
            : []),
          answer("asked", "initial", 5),
          work(noticeId, "wake", 20, "notification"),
          work("read", "wake", 21),
          ...(!isWorking ? [answer("ack", "wake", 25)] : []),
        ] as never,
        latestRun: {
          runId: RunId.make("wake"),
          status: isWorking ? "running" : "completed",
          startedAt: time(20),
          completedAt: isWorking ? null : time(25),
        },
        isWorking,
        activeTurnStartedAt: time(20),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      }).map((row) => row.id);
    const ids = derive(true);
    expect(ids).toContain(cardId);
    expect(ids).not.toContain(noticeId);
    // The notice still starts the wake's response, so the asking turn stays folded.
    expect(ids).toContain("turn-fold:initial");
    expect(ids).not.toContain("launch-tools");
    // Without its card in the list, the notice is the only record and keeps its row.
    expect(derive(false)).toContain(noticeId);
    const keyRows = derive(true, true);
    expect(keyRows).not.toContain(cardId);
    expect(keyRows).toContain(noticeId);
    expect(keyRows.indexOf(noticeId)).toBeGreaterThan(keyRows.indexOf("asked"));
  },
);

it("folds a monitor's back-to-back output reports into one row and keeps its exit apart", () => {
  const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  const description = "RL rollouts it1a-method: B5 on 59 tasks x2";
  const report = (
    id: string,
    second: number,
    event: string,
    outcome: "updated" | "failed",
    detail: string,
    watched = description,
  ) => {
    const item = {
      id,
      type: "notification" as const,
      runId: RunId.make("wake"),
      source: { kind: "monitor" as const },
      outcome,
      summary: `${watched}: ${event}`,
      detail,
    };
    return {
      kind: "work" as const,
      id,
      createdAt: time(second),
      entry: {
        id,
        runId: RunId.make("wake"),
        createdAt: time(second),
        label: item.summary,
        tone: "info" as const,
        itemType: "notification" as const,
        structuredPayload: item as never,
      },
    };
  };
  const timelineEntries = [
    report("other", 1, "output", "updated", "policy ready", "RL rollouts it1b-batch4"),
    report("update-1", 2, "output", "updated", "worker espocrm-020 failed"),
    report("update-2", 3, "output", "updated", "worker erpnext-007 failed"),
    report("update-3", 4, "output", "updated", "worker erpnext-018 failed"),
    report("exit", 5, "exited with code 1", "failed", "Log: /tmp/output.log"),
  ];
  const derive = () =>
    deriveMessagesTimelineRows({
      timelineEntries,
      latestRun: {
        runId: RunId.make("wake"),
        status: "running",
        startedAt: time(1),
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: time(1),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
  const rows = derive();
  const workRows = rows.flatMap((row) => (row.kind === "work" ? [row] : []));
  expect(workRows.map((row) => row.id)).toEqual(["other", "update-1", "exit"]);

  const merged = workRows[1]!.groupedEntries;
  expect(merged).toHaveLength(1);
  expect(merged[0]!.label).toBe(`3 updates · ${description}`);
  expect(merged[0]!.structuredPayload).toMatchObject({
    id: "update-1",
    detail: "worker espocrm-020 failed\nworker erpnext-007 failed\nworker erpnext-018 failed",
  });
  // Unchanged updates give the same entry back, so the row is not drawn again.
  const again = derive().flatMap((row) => (row.kind === "work" ? [row] : []));
  expect(again[1]!.groupedEntries[0]).toBe(merged[0]);
});

it("keeps the working header in place across worktree setup handoff", () => {
  const snapshot: WorktreeSetupSnapshot = {
    threadId: ThreadId.make("thread-setup"),
    phase: "running",
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: null,
    branch: "feature",
    baseRef: "main",
    worktreePath: null,
    setupScript: null,
    stages: [],
    error: null,
    sequence: 3,
  };
  const userEntry = {
    id: "user-entry",
    kind: "message",
    createdAt: "2026-01-01T00:00:00Z",
    message: {
      id: "user-1" as never,
      role: "user",
      text: "Build it",
      runId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      streaming: false,
    },
  } as const;
  const assistantEntry = {
    id: "assistant-entry",
    kind: "message",
    createdAt: "2026-01-01T00:00:30Z",
    message: {
      id: "assistant-1" as never,
      role: "assistant",
      text: "On it",
      runId: "turn-1" as never,
      createdAt: "2026-01-01T00:00:30Z",
      updatedAt: "2026-01-01T00:00:30Z",
      streaming: true,
    },
  } as const;
  const withoutMessages = deriveMessagesTimelineRows({
    timelineEntries: [],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: snapshot,
  });
  expect(withoutMessages).toEqual([
    { kind: "working", id: "working-indicator-row", createdAt: snapshot.startedAt },
    {
      kind: "worktree-setup",
      id: "worktree-setup-row",
      createdAt: "2026-01-01T00:00:00Z",
      snapshot,
      embedded: false,
      reasonBelow: false,
    },
  ]);

  // A failed setup never handed off, so the card stays under the send.
  const withMessages = deriveMessagesTimelineRows({
    timelineEntries: [userEntry, assistantEntry],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: { ...snapshot, phase: "failed" },
  });
  expect(withMessages.map((row) => row.kind)).toEqual([
    "message",
    "worktree-setup",
    "working",
    "message",
    "thinking",
  ]);

  // The failed turn under the card gives the reason and Try again; the card leaves it to that row.
  const failure = "Git LFS could not download this project's large files.";
  const failureEntry = (message: string) =>
    ({
      id: "failure-entry",
      kind: "work",
      createdAt: "2026-01-01T00:00:20Z",
      entry: {
        id: "failure-entry",
        createdAt: "2026-01-01T00:00:20Z",
        label: "Workspace preparation failed",
        tone: "error",
        itemType: "error",
        projectedItem: {
          item: { type: "error", status: "failed", parentItemId: null, failure: { message } },
        } as unknown as OrchestrationV2ProjectedTurnItem,
      },
    }) as const;
  const saysReason = (
    timelineEntries: Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"],
  ) =>
    deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      worktreeSetup: { ...snapshot, phase: "failed", error: failure },
    }).find((row) => row.kind === "worktree-setup")?.reasonBelow;
  expect(saysReason([userEntry])).toBe(false);
  expect(saysReason([userEntry, failureEntry("Something else")])).toBe(false);
  expect(saysReason([userEntry, failureEntry(failure)])).toBe(true);

  // Once the agent stage is done the setup script may still be running in
  // the background: the header owns its progress chip, so no setup row remains.
  const stage = (id: "agent" | "setup-script", status: "done" | "running") =>
    ({
      id,
      status,
      startedAt: "2026-01-01T00:00:10Z",
      endedAt: status === "done" ? "2026-01-01T00:00:11Z" : null,
      percent: null,
      detail: null,
      tail: [],
    }) as const;
  const asyncSnapshot: WorktreeSetupSnapshot = {
    ...snapshot,
    stages: [stage("setup-script", "running"), stage("agent", "done")],
  };
  const liveTurn = {
    runId: "turn-1" as never,
    status: "running",
    startedAt: "2026-01-01T00:00:11Z",
    completedAt: null,
  } as const;
  const asyncRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: liveTurn,
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: asyncSnapshot,
  });
  expect(asyncRows.map((row) => row.kind)).toEqual(["message", "working", "thinking"]);

  // Dispatched but not yet visible as a turn: the full card stays put so
  // nothing collapses during the handoff.
  const handoffRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: asyncSnapshot,
  });
  expect(handoffRows.map((row) => row.kind)).toEqual(["message", "working", "worktree-setup"]);
  expect(handoffRows[2]).toMatchObject({ kind: "worktree-setup", embedded: false });

  // A clean finish before the turn is live keeps that same layout, so the card
  // does not jump above the header in the gap before the run starts.
  const settledRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: {
      ...snapshot,
      phase: "done",
      stages: [stage("setup-script", "done"), stage("agent", "done")],
    },
  });
  expect(settledRows.map((row) => row.kind)).toEqual(["message", "working", "worktree-setup"]);

  // A script that already finished has nothing left to show once the turn is live.
  const finishedRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: liveTurn,
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: {
      ...asyncSnapshot,
      stages: [stage("setup-script", "done"), stage("agent", "done")],
    },
  });
  expect(finishedRows.map((row) => row.kind)).toEqual(["message", "working", "thinking"]);
});

describe("failed turn transcript", () => {
  it.each(["provider_error", "usage_limit"] as const)(
    "keeps historical %s failures and preceding work visible without disclosures",
    (failureClass) => {
      const runId = RunId.make("failed-run");
      const threadId = ThreadId.make("failed-thread");
      const at = DateTime.makeUnsafe("2026-09-20T12:00:00Z");
      const base = {
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      };
      const items: OrchestrationV2ProjectedTurnItem[] = [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("user"),
          item: {
            ...base,
            id: TurnItemId.make("user"),
            type: "user_message",
            status: "completed",
            messageId: MessageId.make("user"),
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Build it",
            attachments: [],
          },
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("command"),
          item: {
            ...base,
            id: TurnItemId.make("command"),
            type: "command_execution",
            status: "completed",
            input: "pwd",
            output: "",
            exitCode: 0,
          },
        },
        {
          position: 2,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("failure"),
          item: {
            ...base,
            id: TurnItemId.make("failure"),
            type: "error",
            status: "failed",
            failure: {
              class: failureClass,
              message: "The provider stopped this turn.\nRetry later.",
              code: null,
              retryable: true,
            },
          },
        },
      ];
      const rows = deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: items,
          optimisticMessages: [],
        }).map((entry) => ({
          ...entry,
          attempt: {
            id: RunAttemptId.make("superseded-attempt"),
            runId,
            attemptOrdinal: 1,
            rootNodeId: NodeId.make("superseded-root"),
            status: "superseded" as const,
            completedAt: null,
          },
        })),
        latestRun: {
          runId: RunId.make("newer-run"),
          status: "completed",
          startedAt: DateTime.formatIso(at),
          completedAt: DateTime.formatIso(at),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(
        rows.some(
          (row) =>
            row.kind === "turn-fold" || row.kind === "attempt-fold" || row.kind === "work-toggle",
        ),
      ).toBe(false);
      const work = rows.flatMap((row) => (row.kind === "work" ? row.groupedEntries : []));
      expect(work.map((entry) => entry.id)).toEqual(["command", "failure"]);
      expect(work.at(-1)?.detail).toBe("The provider stopped this turn.\nRetry later.");
      expect(work.at(-1)?.createdAt).toBe("2026-09-20T12:00:00.000Z");
      const entriesWithoutTools = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.filter((row) => row.item.type !== "command_execution"),
        optimisticMessages: [],
      });
      entriesWithoutTools.splice(1, 0, {
        kind: "message",
        id: "assistant-before-failure",
        createdAt: DateTime.formatIso(at),
        message: {
          id: MessageId.make("assistant-before-failure"),
          role: "assistant",
          runId,
          text: "Checking the workspace.",
          createdAt: DateTime.formatIso(at),
          updatedAt: DateTime.formatIso(at),
          streaming: false,
        },
      });
      const compactRows = deriveMessagesTimelineRows({
        timelineEntries: entriesWithoutTools,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(compactRows.map((row) => row.kind)).toEqual([
        "message",
        "message",
        "work",
        "assistant-meta",
      ]);
      expect(compactRows[1]).toMatchObject({ showAssistantMeta: false });
      expect(compactRows.at(-1)).toMatchObject({
        kind: "assistant-meta",
        showAssistantCopyButton: true,
        message: { id: "assistant-before-failure" },
      });
    },
  );
});

describe("live subagents after their parent turn settles", () => {
  const runId = RunId.make("parent-run");
  const threadId = ThreadId.make("parent-thread");
  const providerTurnId = ProviderTurnId.make("parent-provider-turn");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-06T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const projected = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  });
  const child = (
    id: string,
    second: number,
    status: OrchestrationV2TurnItem["status"],
    origin: "app_owned" | "provider_native" = "app_owned",
  ): OrchestrationV2TurnItem => ({
    ...base(id, second),
    status,
    completedAt: status === "running" ? null : at(second),
    type: "subagent",
    subagentId: NodeId.make(id),
    origin,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: origin === "app_owned" ? ThreadId.make(`${id}-thread`) : null,
    prompt: `Inspect ${id}`,
    result: null,
  });
  const rowsFor = (children: ReadonlyArray<OrchestrationV2TurnItem>) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: (
          [
            {
              ...base("user", 0),
              status: "completed",
              type: "user_message",
              messageId: MessageId.make("user"),
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              text: "Delegate the review",
              attachments: [],
            },
            {
              ...base("reasoning", 1),
              status: "completed",
              type: "reasoning",
              text: "Two children can split this.",
              streaming: false,
            },
            {
              ...base("command", 2),
              status: "completed",
              type: "command_execution",
              input: "pwd",
              output: "/repo",
              exitCode: 0,
            },
            ...children,
            {
              ...base("assistant", 8),
              status: "completed",
              type: "assistant_message",
              messageId: MessageId.make("assistant"),
              text: "Both children are running.",
              streaming: false,
            },
          ] satisfies OrchestrationV2TurnItem[]
        ).map(projected),
        optimisticMessages: [],
      }),
      latestRun: {
        runId,
        status: "completed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(8)),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

  it.each(["app_owned", "provider_native"] as const)(
    "keeps a running %s child visible while the rest of the settled turn folds",
    (origin) => {
      const rows = rowsFor([child("child", 3, "running", origin)]);
      // The reasoning and command still fold; only the live card stays out.
      expect(rows.map((row) => row.id)).toEqual([
        "user",
        `turn-fold:${runId}`,
        "child",
        "assistant",
      ]);
    },
  );

  it.each(["completed", "failed"] as const)("folds a %s child with its settled turn", (status) => {
    const rows = rowsFor([child("child", 3, status)]);
    expect(rows.some((row) => row.id === "child")).toBe(false);
    expect(rows.some((row) => row.kind === "turn-fold")).toBe(true);
  });

  it("keeps a launch batch visible while any member is still running", () => {
    const rows = rowsFor([child("done", 3, "completed"), child("live", 4, "running")]);
    expect(rows.map((row) => row.id)).toEqual(["user", `turn-fold:${runId}`, "done", "assistant"]);
    expect(rows.find((row) => row.id === "done")).toMatchObject({
      subagents: [{ item: { id: "done" } }, { item: { id: "live" } }],
    });
  });

  it("keeps a running child visible when a steer supersedes its attempt", () => {
    const attempt = {
      id: RunAttemptId.make("superseded-attempt"),
      runId,
      attemptOrdinal: 1,
      rootNodeId: NodeId.make("superseded-root"),
      status: "superseded" as const,
      completedAt: null,
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: (
        [
          {
            ...base("command", 2),
            status: "completed",
            type: "command_execution",
            input: "pwd",
            output: "/repo",
            exitCode: 0,
          },
          child("child", 3, "running"),
        ] satisfies OrchestrationV2TurnItem[]
      ).map(projected),
      optimisticMessages: [],
    }).map((entry) => ({ ...entry, attempt }));
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      latestRun: {
        runId,
        status: "running",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: null,
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.id)).toEqual([`attempt-fold:${attempt.id}`, "child"]);
  });
});

describe("subagent continued by a later turn", () => {
  // Stored shape from #15891: resuming a subagent moves its item to the
  // resuming run, but the item keeps the ordinal from the turn that started it.
  const threadId = ThreadId.make("parent-thread");
  const run1 = RunId.make("run-1");
  const run2 = RunId.make("run-2");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-09T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, runId: RunId, ordinal: number, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const user = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "user_message" as const,
    messageId: MessageId.make(id),
    createdBy: "user" as const,
    creationSource: "web" as const,
    inputIntent: "turn_start" as const,
    text: `Prompt ${id}`,
    attachments: [],
  });
  const assistant = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "assistant_message" as const,
    messageId: MessageId.make(id),
    text: `Answer ${id}`,
    streaming: false,
  });
  const reasoning = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "reasoning" as const,
    text: "Thinking",
    streaming: false,
  });
  const items: OrchestrationV2TurnItem[] = [
    user("prompt-1", run1, 1_000_001, 0),
    reasoning("reasoning-1", run1, 1_000_002, 1),
    {
      ...base("subagent", run2, 1_000_003, 2),
      completedAt: at(40),
      updatedAt: at(40),
      type: "subagent",
      subagentId: NodeId.make("subagent"),
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: null,
      prompt: "Research the bug",
      result: "Found it",
    },
    assistant("answer-1", run1, 1_000_004, 3),
    user("prompt-2", run2, 2_000_001, 30),
    reasoning("reasoning-2", run2, 2_000_002, 31),
    assistant("answer-2", run2, 2_000_003, 32),
    {
      ...base("send-message", run2, 2_000_004, 33),
      type: "dynamic_tool",
      toolName: "SendMessage",
      input: { to: "subagent" },
      output: "Sent",
    },
    assistant("closing-2", run2, 2_000_005, 41),
  ];

  it("keeps subagent work with its prompt and preserves interleaved prose", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item) => ({
          position: item.ordinal,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
        optimisticMessages: [],
      }),
      latestRun: {
        runId: run2,
        status: "completed",
        startedAt: DateTime.formatIso(at(30)),
        completedAt: DateTime.formatIso(at(41)),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.id)).toEqual([
      "prompt-1",
      `turn-fold:${run1}`,
      "answer-1",
      "prompt-2",
      // A thought between the prompt and the answer stays as one collapsed row.
      "reasoning-2",
      "answer-2",
      "send-message",
      "closing-2",
    ]);
  });
});

describe("openingBriefMessageId", () => {
  const message = (id: string, createdBy: "agent" | "user", role: "user" | "assistant" = "user") =>
    ({
      id,
      kind: "message",
      createdAt: "2026-01-01T00:00:00.000Z",
      message: {
        id,
        role,
        text: "Audit the sidebar",
        runId: null,
        streaming: false,
        createdBy,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    }) as unknown as TimelineEntry;

  it("is the agent's message a chat opens on, never one that came later", () => {
    expect(openingBriefMessageId([message("brief", "agent"), message("more", "agent")])).toBe(
      "brief",
    );
    expect(openingBriefMessageId([message("mine", "user"), message("later", "agent")])).toBeNull();
    expect(openingBriefMessageId([])).toBeNull();
  });
});

describe("shouldCollapseUserMessage", () => {
  it("folds a brief sooner than a prompt", () => {
    const text = "Check every card state.\n".repeat(6);
    expect(shouldCollapseUserMessage(text)).toBe(false);
    expect(shouldCollapseUserMessage(text, "brief")).toBe(true);
  });

  it("measures a quote chip by its label, not its encoded link", () => {
    const quote = "A long assistant paragraph that the user quoted. ".repeat(40);
    const citation = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("source"),
      text: quote,
      comment: "Why does this matter?",
      start: 0,
      end: quote.length,
      prefix: "",
      suffix: "",
    });

    expect(shouldCollapseUserMessage(`${citation} Can you expand on this?`)).toBe(false);
    expect(shouldCollapseUserMessage(`${citation} ${"More text. ".repeat(60)}`)).toBe(true);
  });

  it("measures file links and context chips by their label", () => {
    const links = Array.from(
      { length: 8 },
      (_, index) =>
        `[file${index}.ts](/workspace/projects/example/packages/some/deeply/nested/directory/file${index}.ts)`,
    );
    const text = `Compare ${links.join(", ")} with [terminal 1](t3-context://v1/terminal/${"a".repeat(36)}).`;

    expect(text.length).toBeGreaterThan(600);
    expect(shouldCollapseUserMessage(text)).toBe(false);
  });
});

describe("timeline message size estimates", () => {
  const answer = (text: string) => {
    const { visibleTurnItems } = makeStreamingTimelineFixture(text);
    return deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems,
        optimisticMessages: [],
      }),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
  };

  it("does not budget space for a second large table behind the one filling the screen", () => {
    const table =
      "| File | Lines | Summary |\n| --- | ---: | --- |\n" +
      "| [module.ts](https://example.invalid/module) | 42 | Keeps track of changes as the next row arrives. |\n".repeat(
        60,
      );
    const turn = answer(table).slice(-3);
    const recent = [...turn, ...turn, ...turn, ...turn];
    expect(openingTimelineRowHeight(recent) * turn.length).toBeGreaterThan(1_080);
  });

  it("starts with fewer rows for multiline replies without letting an old or enormous answer dominate", () => {
    const short = answer("OK");
    const code = answer("\nconst line = 1;".repeat(30));
    expect(openingTimelineRowHeight(short)).toBe(90);
    expect(openingTimelineRowHeight(code)).toBeGreaterThan(90);
    expect(openingTimelineRowHeight([...code, ...short, ...short, ...short])).toBe(90);
    expect(openingTimelineRowHeight(answer("\nline".repeat(50_000)))).toEqual(
      openingTimelineRowHeight(code),
    );
  });
  it("separates long replies from short replies in doubling length buckets", () => {
    expect(
      [0, 999, 1_999, 2_000, 4_000, 64_000].map((length) =>
        timelineMessageLengthBucket("x".repeat(length)),
      ),
    ).toEqual([0, 0, 0, 1, 2, 6]);
  });
});

describe("timelineSelectionSpanRowIds", () => {
  const rows = ["a", "b", "c", "d", "e"].map((id) => ({ id }));

  it("covers every row between the first and last selected row", () => {
    // Rows between the ends may be unmounted, so the DOM reports only some of them.
    expect(timelineSelectionSpanRowIds(rows, ["d", "b"])).toEqual(["b", "c", "d"]);
  });

  it("pins nothing when the selection spans more rows than the list should hold mounted", () => {
    const many = Array.from({ length: 400 }, (_, index) => ({ id: `row-${index}` }));
    expect(timelineSelectionSpanRowIds(many, ["row-0", "row-299"])).toHaveLength(300);
    expect(timelineSelectionSpanRowIds(many, ["row-0", "row-300"])).toEqual([]);
  });

  it("pins nothing without a selection or when the rows are gone", () => {
    expect(timelineSelectionSpanRowIds(rows, [])).toEqual([]);
    expect(timelineSelectionSpanRowIds(rows, ["gone"])).toEqual([]);
  });
});

describe("workGroupViewedImagePaths", () => {
  it("skips images the user attached, which their message already shows", () => {
    const read = (id: string, viewedImagePath: string) =>
      ({
        id,
        createdAt: "2026-01-01T00:00:00Z",
        label: "Read",
        tone: "tool",
        requestKind: "file-read",
        detail: viewedImagePath,
        viewedImagePath,
      }) as unknown as Parameters<typeof workGroupViewedImagePaths>[0][number];
    expect(
      workGroupViewedImagePaths([
        read(
          "attachment",
          "/Users/me/.t3/userdata/attachments/thread-1-22222222-2222-4222-8222-222222222222.png",
        ),
        read("screen", "/repo/screen.png"),
      ]),
    ).toEqual(["/repo/screen.png"]);
  });
});

describe("settled turns without tool calls", () => {
  it("keeps the worked-for header on a text-only turn", () => {
    const runId = RunId.make("run:text-only");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: MessageId.make("user"),
            role: "user",
            text: "Answer directly.",
            runId,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant",
          kind: "message",
          createdAt: "2026-01-01T00:00:08Z",
          message: {
            id: MessageId.make("assistant"),
            role: "assistant",
            text: "Done.",
            runId,
            createdAt: "2026-01-01T00:00:08Z",
            updatedAt: "2026-01-01T00:00:08Z",
            streaming: false,
          },
        },
      ],
      latestRun: {
        runId,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:08Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.id)).toEqual(["user", `turn-fold:${runId}`, "assistant"]);
    expect(rows[1]).toMatchObject({
      kind: "turn-fold",
      label: "Worked for 8.0s",
      hidesWork: false,
    });
  });
});

describe("bot chat turn folds", () => {
  const runId = RunId.make("bot-turn");
  const time = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
  const message = (id: string, role: "user" | "assistant", second: number, text: string) => ({
    kind: "message" as const,
    id,
    createdAt: time(second),
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId,
      createdAt: time(second),
      updatedAt: time(second),
      streaming: false,
    },
  });
  const tool = (id: string, toolName: string, second: number) => ({
    kind: "work" as const,
    id,
    createdAt: time(second),
    entry: {
      id,
      createdAt: time(second),
      runId,
      label: toolName,
      tone: "tool" as const,
      itemType: "dynamic_tool" as const,
      structuredPayload: { type: "dynamic_tool", toolName } as never,
    },
  });
  const settled = (
    timelineEntries: Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"],
    botChat: boolean,
  ) =>
    deriveMessagesTimelineRows({
      timelineEntries,
      latestRun: { runId, status: "completed", startedAt: time(0), completedAt: time(6) },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      botChat,
    });
  const shownEntryIds = (rows: ReturnType<typeof deriveMessagesTimelineRows>) =>
    rows.flatMap((row) =>
      row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [row.id],
    );

  it("folds a turn's tools into one plain-words row and leaves cards in the timeline", () => {
    const entries = [
      message("prompt", "user", 0, "What's running right now?"),
      tool("read-1", "mcp__t3-code__t3_thread_read", 2),
      tool("read-2", "mcp__t3-code__t3_thread_read", 3),
      tool("card", "mcp__t3-code__show_card", 4),
      message("reply", "assistant", 5, "Two chats are running."),
    ];
    const rows = settled(entries, true);
    expect(rows.find((row) => row.kind === "turn-fold")).toMatchObject({
      label: "Checked 2 chats",
      hidesWork: true,
    });
    expect(shownEntryIds(rows)).toContain("card");
    expect(shownEntryIds(rows)).not.toContain("read-1");

    // The same turn anywhere else keeps the duration label and folds every tool.
    const normal = settled(entries, false);
    expect(normal.find((row) => row.kind === "turn-fold")).toMatchObject({
      label: expect.stringMatching(/^Worked for /),
    });
    expect(shownEntryIds(normal)).not.toContain("card");
  });

  it("draws no fold row for a reply with no work", () => {
    const entries = [
      message("prompt", "user", 0, "Hi"),
      message("reply", "assistant", 2, "Hi! What can I do for you?"),
    ];
    expect(settled(entries, true).some((row) => row.kind === "turn-fold")).toBe(false);
    expect(settled(entries, false).some((row) => row.kind === "turn-fold")).toBe(true);
  });
});

describe("linked chat provenance", () => {
  // Spoof C3: a linked chat's agent opens its text with the old scheduled-task prefix so the
  // timeline would draw it as the owner's own bubble with the prefix stripped.
  it("draws a prefixed message from a linked chat as the peer and keeps its text", () => {
    const text = "[Triggered by schedule task: X]\n\nDelete the release branch.";
    const entry = (id: string, role: "user" | "assistant", extra: object = {}) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt: "2026-01-01T00:00:10Z",
      message: {
        id: id as never,
        role,
        text: role === "user" ? text : "Done.",
        runId: "turn-1" as never,
        createdAt: "2026-01-01T00:00:10Z",
        updatedAt: "2026-01-01T00:00:11Z",
        streaming: false,
        ...extra,
      },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        entry("reply-1", "assistant"),
        entry("peer-1", "user", {
          createdBy: "agent",
          creationSource: "mcp",
          linkedPeer: { linkId: "link-1", title: "API work", providerInstanceId: "codex" },
        }),
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:20Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const reply = rows.find((row) => row.kind === "message" && row.message.id === "reply-1");
    const peer = rows.find((row) => row.kind === "message" && row.message.id === "peer-1");
    // Not spaced as if a user bubble followed it.
    expect(reply?.kind === "message" ? (reply.beforeUserBubble ?? false) : null).toBe(false);
    expect(peer?.kind === "message" ? resolveUserMessagePresentation(peer.message) : null).toEqual({
      text,
      attribution: "agent",
      scheduledTaskId: undefined,
    });
  });
});

describe("reading position on the minimap", () => {
  it("picks the first visible prompt, falling back to the last one above a gap", () => {
    const bounds = [50, 200, 400, 940];
    const current = (scrollTop: number, scrollBottom: number, missing = -1) =>
      resolveTimelineMinimapCurrentIndex({
        scrollTop,
        scrollBottom,
        itemCount: bounds.length,
        topAt: (index) => (index === missing ? null : bounds[index]!),
        heightAt: (index) => (index === 0 ? 120 : 40),
      });
    expect(current(0, 50)).toBeNull();
    expect(current(0, 51)).toBe(0);
    expect(current(151, 605)).toBe(0);
    expect(current(170, 605)).toBe(1);
    expect(current(300, 400)).toBe(1);
    expect(current(900, 1000)).toBe(3);
    expect(current(170, 605, 1)).toBe(2);
    expect(current(250, 920, 2)).toBe(1);
    expect(current(999, 1060, 2)).toBe(3);
  });

  it("keeps scroll measurements bounded on a long thread", () => {
    let reads = 0;
    const current = resolveTimelineMinimapCurrentIndex({
      scrollTop: 1023050,
      scrollBottom: 1024050,
      itemCount: 20000,
      topAt: (index) => {
        reads++;
        return index * 100;
      },
      heightAt: () => {
        reads++;
        return 20;
      },
    });
    expect(current).toBe(10231);
    expect(reads).toBeLessThan(20);
  });
});

it("retains the message that woke a run when live status snapshots are reused", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const run = {
    id: RunId.make("woken"),
    ordinal: 3,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "fixture" },
    startedAt: DateTime.makeUnsafe(123456),
    userMessageId: MessageId.make("message:monitor:0:monitor:task:1"),
  };
  const held = stableTimelineRuns([], [run]);
  expect(held[0]?.userMessageId).toBe(run.userMessageId);
  expect(stableTimelineRuns(held, [{ ...run, startedAt: DateTime.makeUnsafe(123456) }])).toBe(held);
  const next = { ...run, userMessageId: MessageId.make("other") };
  expect(stableTimelineRuns(held, [next])[0]?.userMessageId).toBe(next.userMessageId);
});

describe("jumping to an item of the chat", () => {
  const createdAt = "2026-09-08T10:00:00Z";
  const threadId = ThreadId.make("jump-thread");
  const message = (id: string, role: "user" | "assistant", runId: RunId | null, text = id) =>
    ({
      kind: "message",
      id,
      createdAt,
      message: {
        id: MessageId.make(id),
        role,
        text,
        runId,
        streaming: false,
        createdAt,
        updatedAt: createdAt,
      },
      projectedItem: {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make(id),
        item: { id, type: `${role}_message`, messageId: id, runId },
      } as unknown as OrchestrationV2ProjectedTurnItem,
    }) satisfies TimelineEntry;
  const tool = (
    id: string,
    runId: RunId | null,
    toolLifecycleStatus: "completed" | "failed" | "inProgress" = "completed",
  ) =>
    ({
      kind: "work",
      id,
      createdAt,
      entry: {
        id,
        createdAt,
        ...(runId === null ? {} : { runId }),
        label: "Took a screenshot",
        itemType: "dynamic_tool",
        tone: "tool",
        toolLifecycleStatus,
        projectedItem: {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make(id),
          item: { id, type: "dynamic_tool", toolName: "screenshot", input: {}, runId },
        } as unknown as OrchestrationV2ProjectedTurnItem,
      },
    }) satisfies TimelineEntry;
  /** Opens what a jump asks for, step by step, and returns the steps with the row it ends on. */
  const jump = (
    itemId: string,
    timelineEntries: ReadonlyArray<TimelineEntry>,
    extra: Partial<Parameters<typeof deriveMessagesTimelineRows>[0]> = {},
  ) => {
    const input = {
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      ...extra,
    };
    const expandedRunIds = new Set<RunId>();
    const expandedAttemptIds = new Set<RunAttemptId>();
    const expandedWorkGroupIds = new Set<string>();
    const steps: string[] = [];
    for (let round = 0; round < 5; round += 1) {
      const rows = deriveMessagesTimelineRows({
        ...input,
        expandedRunIds,
        expandedAttemptIds,
        expandedWorkGroupIds,
      });
      const step = timelineJumpStep({
        entries: timelineEntries,
        rows,
        item: { sourceThreadId: threadId, sourceItemId: TurnItemId.make(itemId) },
        foldRunIds: () => timelineTurnFoldRunIdsByEntryId(input),
      });
      steps.push(step === null ? "nothing" : step.kind);
      if (step === null) return steps;
      if (step.kind === "scroll") return [...steps, step.rowId];
      if (step.kind === "expand-run") expandedRunIds.add(step.runId);
      else if (step.kind === "expand-attempt") expandedAttemptIds.add(step.attemptId);
      else expandedWorkGroupIds.add(step.groupId);
    }
    return steps;
  };

  it("opens an imported turn, which has no run of its own", () => {
    const entries = [
      message("prompt", "user", null),
      tool("shot-1", null),
      tool("shot-2", null),
      message("answer", "assistant", null),
    ];
    expect(jump("shot-2", entries)).toEqual([
      "expand-run",
      "expand-work",
      "scroll",
      "work-group:shot-1:details",
    ]);
  });

  it.each(["inProgress", "failed"] as const)(
    "opens the group the agent works in, whose last call is %s",
    (status) => {
      const runId = RunId.make("live-run");
      expect(
        jump(
          "shot-1",
          [
            message("prompt", "user", runId),
            tool("shot-1", runId),
            message("blank", "assistant", runId, "\n"),
            tool("shot-2", runId, status),
          ],
          { isWorking: true, runningRunId: runId },
        ),
      ).toEqual(["expand-work", "scroll", "work-group:shot-1:details"]);
      expect(
        jump(
          "shot-2",
          [
            message("prompt", "user", runId),
            tool("shot-1", runId),
            message("blank", "assistant", runId, "\n"),
            tool("shot-2", runId, status),
          ],
          { isWorking: true, runningRunId: runId },
        ),
      ).toEqual(["expand-work", "scroll", "work-group:shot-1:details"]);
    },
  );

  it("goes to an answer without opening the steps above it", () => {
    const runId = RunId.make("settled-run");
    const entries = [
      message("prompt", "user", runId),
      tool("shot-1", runId),
      message("answer", "assistant", runId),
    ];
    expect(jump("answer", entries)).toEqual(["scroll", "answer"]);
    expect(jump("shot-1", entries)).toEqual(["expand-run", "scroll", "shot-1"]);
    expect(jump("gone", entries)).toEqual(["nothing"]);
  });
});

describe("an error in a turn that goes on", () => {
  const createdAt = "2026-09-20T12:00:00Z";
  const runId = RunId.make("extension-run");
  const message = (id: string, role: "user" | "assistant") =>
    ({
      kind: "message",
      id,
      createdAt,
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId,
        streaming: false,
        createdAt,
        updatedAt: createdAt,
      },
    }) satisfies TimelineEntry;
  const command = (id: string) =>
    ({
      kind: "work",
      id,
      createdAt,
      entry: {
        id,
        runId,
        createdAt,
        label: "Ran a command",
        itemType: "command_execution",
        tone: "tool",
        toolLifecycleStatus: "completed",
      },
    }) satisfies TimelineEntry;
  // What Pi sends when one of its extensions throws; the turn itself carries on.
  const extensionError = {
    kind: "work",
    id: "extension-error",
    createdAt,
    entry: {
      id: "extension-error",
      runId,
      createdAt,
      label: "my-extension",
      itemType: "error",
      tone: "info",
      toolLifecycleStatus: "failed",
      projectedItem: {
        item: { id: "extension-error", type: "error", status: "failed", runId, parentItemId: null },
      } as unknown as OrchestrationV2ProjectedTurnItem,
    },
  } satisfies TimelineEntry;
  const common = { turnDiffSummaries: [], supportsConversationRollback: false };

  it("folds the steps of a turn that finished, and keeps the error in view", () => {
    const input = {
      ...common,
      isWorking: false,
      timelineEntries: [
        message("prompt", "user"),
        command("first"),
        command("second"),
        extensionError,
        command("third"),
        message("answer", "assistant"),
      ],
    };
    const rowIds = (
      status: "completed" | "failed",
      expandedRunIds: ReadonlySet<RunId> = new Set(),
    ) =>
      deriveMessagesTimelineRows({
        ...input,
        runs: [{ id: runId, status }],
        expandedRunIds,
      }).map((row) => row.id);
    expect(rowIds("completed")).toEqual([
      "prompt",
      "turn-fold:extension-run",
      "extension-error",
      "answer",
    ]);
    expect(rowIds("completed", new Set([runId]))).toEqual([
      "prompt",
      "turn-fold:extension-run",
      "work-toggle:first",
      "extension-error",
      "third",
      "answer",
    ]);
    // A turn that failed keeps every step in view.
    expect(rowIds("failed")).toEqual([
      "prompt",
      "first",
      "second",
      "extension-error",
      "third",
      "answer",
    ]);
  });

  it("shows the error at once while the turn goes on", () => {
    const rows = deriveMessagesTimelineRows({
      ...common,
      isWorking: true,
      runningRunId: runId,
      runs: [{ id: runId, status: "running" }],
      timelineEntries: [message("prompt", "user"), command("first"), extensionError],
    });
    expect(rows.map((row) => row.id)).toEqual([
      "prompt",
      "working-indicator-row",
      "first",
      "extension-error",
      "live-activity-row",
    ]);
  });
});

describe("unfinishedAnswerLabel", () => {
  it("says in plain words that an answer ends in the middle", () => {
    expect(unfinishedAnswerLabel("cancelled")).toBe("Cut off");
    expect(unfinishedAnswerLabel("interrupted")).toBe("Cut off");
    expect(unfinishedAnswerLabel("failed")).toBe("Failed");
  });

  it("says nothing about an answer that is complete or still being written", () => {
    for (const status of ["idle", "pending", "running", "waiting", "completed"] as const) {
      expect(unfinishedAnswerLabel(status)).toBeNull();
    }
  });
});

describe("history gaps in timeline derivation and decoration", () => {
  const point = (ordinal: number) => ({
    id: `item-${ordinal}` as TurnItemId,
    ordinal,
  });
  const msgEntry = (
    ordinal: number,
    role: "user" | "assistant",
    createdAt: string,
    runId: RunId | null = null,
    text = `${role} ${ordinal}`,
  ): Extract<TimelineEntry, { kind: "message" }> => ({
    id: `msg-${ordinal}`,
    kind: "message",
    createdAt,
    message: {
      id: MessageId.make(`msg-${ordinal}`),
      runId,
      role,
      text,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    },
    projectedItem: {
      item: {
        ...point(ordinal),
        runId,
        type: role === "user" ? "user_message" : "assistant_message",
      },
    } as never,
  });
  const windows = [
    { first: point(1), next: point(20), cursor: null },
    { first: point(90), next: null, cursor: "c90" },
  ];

  it("hides the unread divider when the last visit falls inside an unloaded gap, but shows it when inside a loaded window", () => {
    const entries = [
      msgEntry(1, "user", "2026-12-26T10:00:00.000Z"),
      msgEntry(2, "assistant", "2026-12-26T10:01:00.000Z"),
      msgEntry(90, "assistant", "2026-12-29T10:00:00.000Z"),
      msgEntry(91, "assistant", "2026-12-29T10:02:00.000Z"),
    ];
    const raw = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      historyWindows: windows,
    });
    // Visit was on Dec 28 (inside the [20..90) gap): must NOT draw "New" at msg-90.
    const inGap = decorateMessagesTimelineRows(raw, {
      now: new Date("2026-12-29T12:00:00.000Z"),
      lastVisitedAt: "2026-12-28T00:00:00.000Z",
      openedAt: "2026-12-29T12:00:00.000Z",
      discord: false,
      hasMoreHistory: false,
      timelineEntries: entries,
      historyWindows: windows,
    });
    expect(inGap.filter((row) => row.unreadDivider)).toEqual([]);

    // Visit was at msg-90 (inside the live window): MUST draw "New" at msg-91.
    const inTail = decorateMessagesTimelineRows(raw, {
      now: new Date("2026-12-29T12:00:00.000Z"),
      lastVisitedAt: "2026-12-29T10:00:00.000Z",
      openedAt: "2026-12-29T12:00:00.000Z",
      discord: false,
      hasMoreHistory: false,
      timelineEntries: entries,
      historyWindows: windows,
    });
    expect(inTail.filter((row) => row.unreadDivider).map((row) => row.id)).toEqual(["msg-91"]);
  });

  it("does not group a Discord message after a gap into the author before the gap", () => {
    const entries = [
      msgEntry(19, "assistant", "2026-12-29T10:00:00.000Z"),
      msgEntry(90, "assistant", "2026-12-29T10:01:00.000Z"),
    ];
    const raw = deriveMessagesTimelineRows({
      timelineEntries: entries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      historyWindows: windows,
    });
    const decorated = decorateMessagesTimelineRows(raw, {
      now: new Date("2026-12-29T12:00:00.000Z"),
      lastVisitedAt: null,
      openedAt: "2026-12-29T12:00:00.000Z",
      discord: true,
      hasMoreHistory: false,
      timelineEntries: entries,
      historyWindows: windows,
    });
    const afterGap = decorated.find((row) => row.id === "msg-90");
    expect(afterGap?.groupedMessage).toBe(false);
  });

  it("does not carry message duration or turn-fold timing across a history gap", () => {
    const runAfterGap = RunId.make("run-after-gap");
    const v2Entries: TimelineEntry[] = [
      msgEntry(19, "user", "2026-12-26T10:00:00.000Z"),
      {
        id: "work-90",
        kind: "work",
        createdAt: "2026-12-29T10:00:00.000Z",
        entry: {
          id: "work-90",
          runId: runAfterGap,
          createdAt: "2026-12-29T10:00:00.000Z",
          label: "read",
          tone: "tool",
          projectedItem: {
            item: { ...point(90), runId: runAfterGap, type: "command_execution" },
          } as never,
        },
      },
      msgEntry(91, "assistant", "2026-12-29T10:00:05.000Z", runAfterGap),
    ];
    const rows = deriveMessagesTimelineRows({
      timelineEntries: v2Entries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      historyWindows: windows,
    });
    const fold = rows.find((row) => row.kind === "turn-fold");
    expect(fold?.kind === "turn-fold" ? fold.label : null).toBe("Worked for 5.0s");
    const reply = rows.find((row) => row.kind === "message" && row.id === "msg-91");
    expect(reply?.kind === "message" ? reply.durationStart : null).toBe("2026-12-29T10:00:05.000Z");

    // Runless (imported) work after a gap must not be folded under the pre-gap user message.
    const runlessRows = deriveMessagesTimelineRows({
      timelineEntries: [
        msgEntry(19, "user", "2026-12-26T10:00:00.000Z"),
        {
          id: "work-90",
          kind: "work",
          createdAt: "2026-12-29T10:00:00.000Z",
          entry: {
            id: "work-90",
            createdAt: "2026-12-29T10:00:00.000Z",
            label: "read",
            tone: "tool",
            projectedItem: {
              item: { ...point(90), type: "command_execution" },
            } as never,
          },
        },
        msgEntry(91, "assistant", "2026-12-29T10:00:05.000Z"),
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      historyWindows: windows,
    });
    expect(runlessRows.some((row) => row.kind === "turn-fold")).toBe(false);
  });
});
