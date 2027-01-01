import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  compactOverviewDigest,
  overviewDigest,
  overviewSections,
  overviewListRows,
  overviewDigestByEnvironment,
  overviewSummaryPlainText,
} from "./overviewDigest.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import { resolveThreadLastActivityAt } from "./state/models.ts";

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

  it("keeps a settled lead in In progress while its subagents are still running", () => {
    const leadId = ThreadId.make("lead");
    const settledLead = chat("lead", {
      status: "completed",
      latestRunCompletedAt: ago(2),
      settledOverride: "settled",
      settledAt: ago(1),
      longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 3 },
    });
    const runningChild = chat("child", {
      status: "running",
      activeRunId: runId,
      lineage: {
        parentThreadId: leadId,
        rootThreadId: leadId,
        relationshipToParent: "subagent",
      },
    });
    const busy = overviewDigest([settledLead, runningChild], since, now);
    expect(busy.working.map(({ shell }) => shell.id)).toEqual([leadId]);
    expect(busy.finished).toEqual([]);

    const quietLead = {
      ...settledLead,
      longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 0 },
    };
    const doneChild = {
      ...runningChild,
      status: "completed" as const,
      activeRunId: null,
      latestRunCompletedAt: ago(1),
    };
    const quiet = overviewDigest([quietLead, doneChild], since, now);
    expect(quiet.working).toEqual([]);
    expect(quiet.finished).toEqual([]);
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

  it("shows a result when only a dev server remains, including under a lead", () => {
    const server = { taskId: "dev", kind: "command" } as const;
    const finished = {
      status: "completed",
      latestRunCompletedAt: ago(3),
      pendingBackgroundTasks: [server],
      longRunningWork: { monitorCount: 0, backgroundTaskCount: 1, runningSubagentCount: 0 },
    } as const;
    const lead = chat("lead", { status: "completed", latestRunCompletedAt: ago(4) });
    const digest = overviewDigest(
      [
        chat("preview", finished),
        lead,
        chat("child", {
          ...finished,
          lineage: {
            rootThreadId: lead.id,
            parentThreadId: lead.id,
            relationshipToParent: "subagent",
          },
        }),
        chat("test", { ...finished, pendingBackgroundTasks: [{ ...server, wakesAgent: true }] }),
        chat("watch", {
          ...finished,
          pendingBackgroundTasks: [server, { taskId: "watch", kind: "monitor" }],
        }),
      ],
      since,
      now,
    );
    expect(digest.working.map(({ shell }) => shell.id)).toEqual(["test", "watch"]);
    expect(digest.finished.map(({ shell }) => shell.id)).toEqual(["preview", "lead"]);
  });

  it("times a lead by its longest running subagent, through the turns their reports start", () => {
    const leadId = ThreadId.make("lead");
    const child = (id: string, minutes: number, parentThreadId = leadId) =>
      chat(id, {
        status: "running",
        activeRunId: runId,
        activityRunStartedAt: ago(minutes),
        lineage: { rootThreadId: leadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const team = [child("new", 2), child("long", 40), child("nested", 50, ThreadId.make("new"))];
    const time = (fields: Partial<OrchestrationV2ThreadShell>, shells = team) => {
      const { working } = overviewDigest([chat("lead", fields), ...shells], since, now);
      return working.map(({ at }) => (now - at) / 60_000);
    };
    const waiting = {
      status: "completed",
      latestUserAuthoredMessageAt: ago(45),
      latestRunStartedAt: ago(1),
      latestRunCompletedAt: ago(0),
    } as const;
    expect(time(waiting)).toEqual([50]);
    const reading = {
      ...waiting,
      status: "running",
      activeRunId: runId,
      latestUserAuthoredMessageAt: ago(55),
      latestRunCompletedAt: null,
    } as const;
    expect(time(reading)).toEqual([50]);
    // Something more was asked meanwhile. The row keeps its clock, and so its place, through that
    // turn and every later one a report starts.
    const asked = { latestUserAuthoredMessageAt: ago(1) };
    expect(time({ ...reading, ...asked })).toEqual([50]);
    expect(time({ ...waiting, ...asked })).toEqual([50]);
    // Subagents on another computer are only in the lead's own list.
    const remote = (minutes: number) =>
      ({
        taskId: `far-${minutes}`,
        kind: "subagent",
        startedAt: DateTime.formatIso(ago(minutes)),
      }) as const;
    expect(time({ ...waiting, pendingBackgroundTasks: [remote(3), remote(30)] }, [])).toEqual([30]);
    // Work that names no start is timed from the end of the lead's turn, as before.
    const watch = { taskId: "watch", kind: "monitor" } as const;
    expect(time({ ...waiting, pendingBackgroundTasks: [watch] }, [])).toEqual([0]);
  });

  it("keeps a lead whose subagents a limit paused in progress until they are done", () => {
    const usageLimitPause = { resetAt: DateTime.formatIso(ago(-90)), planName: "Codex" };
    const lead = chat("lead", {
      status: "completed",
      latestRunCompletedAt: ago(4),
      longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 0 },
      pendingBackgroundTasks: [
        { taskId: "a", kind: "subagent", childThreadId: ThreadId.make("child"), usageLimitPause },
      ],
    });
    // Its own turn ended at the limit, which is not a result the lead overlooked.
    const child = chat("child", {
      status: "failed",
      lastErrorClass: "usage_limit",
      latestRunCompletedAt: ago(20),
      lineage: { parentThreadId: lead.id, rootThreadId: lead.id, relationshipToParent: "subagent" },
    });
    // The lead can also wait for it inside its turn.
    const usageLimit = { resetAt: usageLimitPause.resetAt, autoResume: true };
    const blocked = chat("lead", {
      status: "running",
      activeRunId: runId,
      activityRunStatus: "running",
      latestRunStartedAt: ago(25),
      blockedOnThreadWait: true,
      overviewWaitTargets: [{ reference: "child" }],
    });
    const pausedChild = {
      ...child,
      limitRecovery: { ...usageLimit, runId: child.latestRunId!, delegated: usageLimitPause },
    };
    for (const shells of [[lead], [lead, child], [blocked, pausedChild]]) {
      const { working, finished, stuck } = overviewDigest(shells, since, now);
      expect(stuck).toEqual([]);
      expect(finished).toEqual([]);
      expect(working.map(({ shell }) => shell.id)).toEqual(["lead"]);
    }
    const settled = { ...lead, settledOverride: "settled" as const, settledAt: ago(1) };
    expect(overviewDigest([settled], since, now).working).toEqual([]);
  });

  it("counts a quiet agent as working without adding to the requests", () => {
    const digest = overviewDigestByEnvironment(
      [
        {
          environmentId: EnvironmentId.make("desk"),
          source: chat("silent", {
            status: "running",
            activeRunId: runId,
            latestRunStartedAt: ago(90),
            updatedAt: ago(45),
          }),
        },
      ],
      [],
      since,
      now,
    );
    const rows = overviewListRows(digest);
    expect(rows.working).toMatchObject([
      { kind: "no-progress", detail: "No new output for 45 min" },
    ]);
    expect(rows.stuck).toEqual([]);
    expect(overviewSections(digest, 1).map((section) => section.count)).toEqual([1, 1, 0]);
  });

  it("does not call a chat stuck for the time its computer was away", () => {
    const [here, away] = [EnvironmentId.make("here"), EnvironmentId.make("away")];
    const running = { status: "running", activeRunId: runId, latestRunStartedAt: ago(90) } as const;
    const shells = [
      { environmentId: away, source: chat("cut off", { ...running, updatedAt: ago(40) }) },
      { environmentId: away, source: chat("was quiet", { ...running, updatedAt: ago(75) }) },
      { environmentId: here, source: chat("silent", { ...running, updatedAt: ago(35) }) },
    ];
    const stuck = (connected?: ReadonlyArray<EnvironmentId>) =>
      overviewDigestByEnvironment(shells, [], since, now, connected).stuck.map(
        ({ shell, detail }) => `${shell.id}: ${detail}`,
      );
    expect(stuck([here])).toEqual([
      "silent: No new output for 35 min",
      "was quiet: No new output for 35 min",
    ]);
    expect(stuck([here, away])).toHaveLength(3);
    expect(stuck()).toHaveLength(3);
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
    const building = {
      ...lead,
      currentStep: {
        itemType: "command_execution",
        detail: "build",
        startedAt: ago(3),
        running: true,
      },
    };
    expect(overviewDigest([building, child], since, now).stuck).toEqual([]);
  });

  it("matches actual thread wait targets and their run rather than unrelated child chats", () => {
    const leadId = ThreadId.make("lead");
    const childId = ThreadId.make("child");
    const taskId = NodeId.make("child-task-with-a-long-node-id");
    const lead = chat("lead", {
      status: "running",
      activeRunId: runId,
      blockedOnThreadWait: true,
      currentStep: {
        itemType: "dynamic_tool",
        detail: "t3_thread_wait",
        startedAt: ago(3),
        running: true,
      },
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

  it.each([29, 30, 45, 2_280])(
    "keeps an active command working after %i minutes without output in both lists",
    (minutes) => {
      const source = chat("train", {
        activeRunId: runId,
        status: "running",
        latestRunStartedAt: ago(minutes + 1),
        updatedAt: ago(minutes),
        currentStep: {
          itemType: "command_execution",
          detail: "python3 train.py",
          startedAt: ago(minutes),
          running: true,
        },
      });
      expect(
        resolveThreadLastActivityAt({ source, updatedAt: DateTime.formatIso(source.updatedAt) }),
      ).toBeNull();
      const digest = overviewDigestByEnvironment(
        [{ source, environmentId: EnvironmentId.make("test") }],
        [],
        since,
        now,
      );
      expect(digest.stuck).toEqual([]);
      expect(digest.working.map((row) => row.shell.id)).toEqual([source.id]);
      expect(overviewSections(digest, 0).map((section) => section.count)).toEqual([0, 1, 0]);
      expect(overviewDigest([source], since, now, new Set([source.id])).working).toEqual([]);
    },
  );

  it("a completed command can go quiet, but a fresh message or active background task takes precedence", () => {
    const silent = chat("build", {
      activeRunId: runId,
      status: "running",
      updatedAt: ago(50),
      latestRunStartedAt: ago(60),
      currentStep: {
        itemType: "command_execution",
        detail: "build",
        startedAt: ago(45),
        running: false,
      },
    });
    const activity = (source: OrchestrationV2ThreadShell) =>
      resolveThreadLastActivityAt({ source, updatedAt: DateTime.formatIso(source.updatedAt) });
    expect(overviewDigest([silent], since, now).stuck[0]?.kind).toBe("no-progress");
    expect(Date.parse(activity(silent)!)).toBe(now - 45 * 60_000);
    const background = {
      ...silent,
      pendingBackgroundTasks: [{ taskId: "train", kind: "command" as const }],
    };
    expect(overviewDigest([background], since, now).stuck).toEqual([]);
    expect(activity(background)).toBeNull();
    const fresh = {
      ...silent,
      latestVisibleMessage: {
        id: MessageId.make("progress"),
        role: "assistant" as const,
        text: "Built.",
        updatedAt: ago(2),
      },
    };
    expect(overviewDigest([fresh], since, now).stuck).toEqual([]);
    expect(Date.parse(activity(fresh)!)).toBe(now - 2 * 60_000);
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
    const failedSubagent = chat("failed-subagent", {
      status: "failed",
      latestRunCompletedAt: ago(40),
      lastError: "The model stopped answering twice in a row.",
      lineage: {
        parentThreadId: ThreadId.make("lead"),
        rootThreadId: ThreadId.make("lead"),
        relationshipToParent: "subagent",
      },
    });
    expect(overviewDigest([failedSubagent], since, now).stuck).toEqual([]);
  });

  it("keeps a chat whose failed turn is tried again by itself among the working ones", () => {
    const digest = overviewDigest(
      [
        chat("tries again", {
          status: "failed",
          latestRunCompletedAt: ago(1),
          lastError: "Overloaded",
          providerRetryAt: DateTime.formatIso(ago(-1)),
        }),
      ],
      since,
      now,
    );
    expect(digest.stuck).toEqual([]);
    expect(digest.working.map((row) => row.shell.title)).toEqual(["tries again"]);
  });

  it("does not count a finished chat that only watches its pull request as working", () => {
    const digest = overviewDigest(
      [
        chat("pr-only", {
          status: "completed",
          latestRunCompletedAt: ago(5),
          pendingBackgroundTasks: [
            {
              taskId: "pull-request-watch:github.com/acme/app#7",
              description: "Watching pull request #7",
              kind: "monitor",
            },
          ],
        }),
      ],
      since,
      now,
    );
    expect(digest.working).toEqual([]);
    expect(digest.finished.map((row) => row.shell.title)).toEqual(["pr-only"]);
  });

  it("discounts watched pull requests from the monitor count but keeps other monitors", () => {
    const watched = (monitorCount: number) =>
      chat("watched", {
        status: "completed",
        latestRunCompletedAt: ago(5),
        pendingBackgroundTasks: [7, 8].map((number) => ({
          taskId: `pull-request-watch:github.com/acme/app#${number}`,
          kind: "monitor" as const,
        })),
        longRunningWork: { monitorCount, backgroundTaskCount: 0, runningSubagentCount: 0 },
      });
    const digest = overviewDigest([watched(2)], since, now);
    expect(digest.finished.map((row) => row.shell.title)).toEqual(["watched"]);
    expect(digest.working).toEqual([]);

    expect(overviewDigest([watched(3)], since, now).working).toHaveLength(1);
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

  it("lists running chats beside many that wait or stopped, and says what it leaves out", () => {
    const many = (count: number, id: string, fields: Partial<OrchestrationV2ThreadShell>) =>
      Array.from({ length: count }, (_, index) => chat(`${id}-${index}`, fields));
    const waiting = many(15, "asks", {});
    const digest = overviewDigest(
      [
        ...many(12, "failed", { status: "failed", latestRunCompletedAt: ago(5) }),
        ...many(9, "done", { status: "completed", latestRunCompletedAt: ago(5) }),
        ...many(6, "busy", { status: "running", activeRunId: runId }),
      ],
      since,
      now,
    );
    const attention = waiting.map((shell) => ({ shell, at: now, detail: "Which one?" }));
    const [head, ...rows] = compactOverviewDigest(digest, attention, now).split("\n");
    expect(rows.map((row) => row.split(" · ")[1])).toEqual([
      ...Array.from({ length: 8 }, () => "Needs you"),
      ...Array.from({ length: 4 }, () => "Stuck"),
      ...Array.from({ length: 4 }, () => "Finished"),
      ...Array.from({ length: 4 }, () => "Working"),
    ]);
    expect(head).toMatch(/Not listed: 7 needs you, 8 stuck, 5 finished, 2 working\.$/u);
  });
});

describe("overviewSummaryPlainText", () => {
  it("calls a chat without a title yet a new chat, as the chat list does", () => {
    const shell = chat("untitled", { title: "New thread", status: "running", activeRunId: runId });
    const summary = compactOverviewDigest(overviewDigest([shell], since, now), [], now);
    expect(summary).toContain("New chat");
    expect(summary).not.toContain("New thread");
  });

  it("keeps link titles and drops markup and line breaks", () => {
    expect(
      overviewSummaryPlainText(
        "**[Fix login](t3-thread://v1/abc)** asks which `token` to keep.\n- [Docs](https://x.dev) finished.",
      ),
    ).toBe("Fix login asks which token to keep. Docs finished.");
  });

  it("drops all of a link to a file in a folder with parentheses", () => {
    expect(overviewSummaryPlainText("[page.tsx](app/(auth)/page.tsx) is done.")).toBe(
      "page.tsx is done.",
    );
  });
});
