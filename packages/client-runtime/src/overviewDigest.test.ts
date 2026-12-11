import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";
import { NodeId, RunId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  compactOverviewDigest,
  overviewDigest,
  overviewSections,
  overviewSummaryPlainText,
} from "./overviewDigest.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const now = Date.parse("2026-12-07T03:00:00Z");
const since = now - 60 * 60_000;
const ago = (minutes: number) => DateTime.makeUnsafe(now - minutes * 60_000);
const runId = RunId.make("run");

function chat(id: string, fields: Partial<OrchestrationV2ThreadShell> = {}) {
  const threadId = ThreadId.make(id);
  return {
    ...v2ThreadShell,
    id: threadId,
    title: id,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    latestRunId: runId,
    updatedAt: ago(12),
    ...fields,
  } satisfies OrchestrationV2ThreadShell;
}

describe("overviewDigest", () => {
  it("prioritizes the live update over the original task and keeps counts local", () => {
    const active = chat("build", {
      status: "running",
      activeRunId: runId,
      latestRequest: "Fix build",
      replyPreview: "Signing the app",
    });
    const digest = overviewDigest([active], since, now);
    expect(digest.working[0]?.detail).toBe("Signing the app");
    expect(
      overviewSections({ working: [], stuck: [], finished: [] }, 2).map((s) => s.count),
    ).toEqual([2, 0, 0]);
  });

  it("keeps an unanswered chat in Needs you only, even after its turn ends", () => {
    const ended = chat("asked", { status: "completed", latestRunCompletedAt: ago(1) });
    const resumed = chat("resumed", {
      status: "completed",
      latestRunCompletedAt: ago(3),
      latestUserMessageAt: ago(1),
    });
    const busy = chat("approval", { status: "running", activeRunId: runId });
    const digest = overviewDigest([ended, busy, resumed], since, now, new Set([ended.id, busy.id]));
    expect(digest).toEqual({ finished: [], working: [], stuck: [] });
  });

  it("sorts finished chats since the last look and excludes archived, settled and helper chats", () => {
    const finished = { status: "completed", latestRunCompletedAt: ago(12) } as const;
    const digest = overviewDigest(
      [
        chat("older", { ...finished, replyPreview: "Tests passed." }),
        chat("newer", { ...finished, latestRunCompletedAt: ago(1) }),
        chat("stale", { ...finished, latestRunCompletedAt: ago(60) }),
        chat("archived", { ...finished, archivedAt: ago(10) }),
        chat("settled", { ...finished, settledAt: ago(10) }),
        chat("overview-briefing", finished),
      ],
      since,
      now,
    );
    expect(digest.finished.map(({ shell, detail }) => [shell.id, detail])).toEqual([
      ["newer", null],
      ["older", "Tests passed."],
    ]);
  });

  it("shows active and background work under the lead chat", () => {
    const leadId = ThreadId.make("lead");
    const digest = overviewDigest(
      [
        chat("active", {
          status: "running",
          activeRunId: runId,
          activityRunStartedAt: ago(12),
          latestRequest: "Fix the build",
        }),
        chat("background", {
          status: "completed",
          latestRunCompletedAt: ago(5),
          longRunningWork: { monitorCount: 1, backgroundTaskCount: 0, runningSubagentCount: 0 },
        }),
        chat("lead"),
        chat("child", {
          status: "running",
          activeRunId: runId,
          lineage: {
            parentThreadId: leadId,
            rootThreadId: leadId,
            relationshipToParent: "subagent",
          },
        }),
      ],
      since,
      now,
    );
    expect(digest.working.map(({ shell }) => shell.id).sort()).toEqual([
      "active",
      "background",
      "lead",
    ]);
    expect(digest.working.find(({ shell }) => shell.id === "active")).toMatchObject({
      at: now - 12 * 60_000,
      detail: "Fix the build",
    });
    expect(digest.finished).toEqual([]);
  });

  it("flags a wait only once every named child is finished for two minutes", () => {
    const childId = ThreadId.make("child");
    const lead = chat("lead", {
      status: "waiting",
      pendingBackgroundTasks: [{ taskId: "subagent", kind: "subagent", childThreadId: childId }],
    });
    const child = chat("child", {
      status: "completed",
      latestRunCompletedAt: ago(2),
      lineage: { parentThreadId: lead.id, rootThreadId: lead.id, relationshipToParent: "subagent" },
    });
    expect(overviewDigest([lead, child], since, now).stuck).toMatchObject([
      { kind: "finished-subagents", detail: "Says it's waiting, but its subagents are done" },
    ]);
    expect(overviewDigest([lead, child], since, now - 1).stuck).toEqual([]);
    expect(overviewDigest([lead], since, now).stuck).toEqual([]);
  });

  it("matches actual thread wait targets and their run rather than unrelated child chats", () => {
    const leadId = ThreadId.make("lead");
    const childId = ThreadId.make("child");
    const taskId = NodeId.make("child-task-with-a-long-node-id");
    const lead = chat("lead", {
      status: "running",
      activeRunId: runId,
      blockedOnThreadWait: true,
      overviewWaitTargets: [{ reference: delegatedTaskHandle(taskId), runId }],
      longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 1 },
    });
    const child = chat(childId, {
      status: "completed",
      latestRunCompletedAt: ago(2),
      forkedFrom: { type: "node", nodeId: taskId },
      lineage: { parentThreadId: leadId, rootThreadId: leadId, relationshipToParent: "subagent" },
    });
    expect(overviewDigest([lead, child], since, now).stuck).toMatchObject([
      { kind: "finished-subagents" },
    ]);
    expect(
      overviewDigest([lead, { ...child, latestRunId: RunId.make("another") }], since, now).stuck,
    ).toEqual([]);
  });

  it("flags lack of output at thirty minutes only when there is no live background work", () => {
    const quiet = chat("quiet", {
      status: "running",
      activeRunId: runId,
      latestRunStartedAt: ago(48),
      updatedAt: ago(45),
    });
    expect(overviewDigest([quiet], since, now).stuck).toMatchObject([
      { kind: "no-progress", detail: "No new output for 45 min" },
    ]);
    expect(overviewDigest([quiet], since, now - 15 * 60_000 - 1).stuck).toEqual([]);
    expect(
      overviewDigest(
        [
          {
            ...quiet,
            longRunningWork: { monitorCount: 1, backgroundTaskCount: 0, runningSubagentCount: 0 },
          },
        ],
        since,
        now,
      ).stuck,
    ).toEqual([]);
  });

  it("flags a recent canonical failure unless Needs you already has it or a later message arrived", () => {
    const failed = chat("failed", {
      status: "failed",
      latestRunCompletedAt: ago(40),
      lastError: "Something broke.\nAnother line.",
    });
    expect(overviewDigest([failed], since, now).stuck).toMatchObject([
      { kind: "failed", detail: "Stopped: Something broke." },
    ]);
    expect(overviewDigest([failed], since, now, new Set([failed.id])).stuck).toEqual([]);
    expect(overviewDigest([failed], since, now + 24 * 60 * 60_000).stuck).toEqual([]);
    expect(overviewDigest([{ ...failed, latestUserMessageAt: ago(39) }], since, now).stuck).toEqual(
      [],
    );
  });

  it("caps the summary at twenty single-line items with short details", () => {
    const shells = Array.from({ length: 25 }, (_, index) =>
      chat(`done-${index}`, {
        status: "completed",
        latestRunCompletedAt: ago(3),
        replyPreview: "test output\n".repeat(30),
      }),
    );
    const lines = compactOverviewDigest(overviewDigest(shells, since, now), [], now).split("\n");
    expect(lines).toHaveLength(21);
    expect(lines[0]).toContain("past 3 hours");
    expect(lines[1]).toContain("t3-thread://v1/done-0");
    expect(lines[1]).not.toContain("test output ".repeat(15));
  });
});

describe("overviewSummaryPlainText", () => {
  it("keeps link titles and drops markup and line breaks", () => {
    expect(
      overviewSummaryPlainText(
        "**[Fix login](t3-thread://v1/abc)** asks which `token` to keep.\n- [Docs](https://x.dev) finished.",
      ),
    ).toBe("Fix login asks which token to keep. Docs finished.");
  });
});
