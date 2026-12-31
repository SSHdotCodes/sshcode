import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadShell,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { sessionBoxName } from "@t3tools/shared/sessionBoxes";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveChatStatus } from "./chatOrder.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  compareSessionBoxes,
  presentSessionBoxCached,
  sessionBoxConnectionPresentation,
  sessionBoxGroup,
  sessionBoxFacesFor,
  sessionBoxFaceThreads,
  sessionBoxSiblingShare,
  sessionBoxStepText,
  workStatusLines,
} from "./sessionBoxes.ts";

const environmentId = EnvironmentId.make("environment-boxes");
const title = "Improve repository browser rendering and keyboard navigation";
const now = DateTime.toEpochMillis(v2ThreadShell.updatedAt);

describe("what a working chat says it is doing", () => {
  it("explains a 38-hour command and the age of its last reply without disclosing either body", () => {
    const current = now + (38 * 60 + 24) * 60_000;
    const shell = {
      ...v2ThreadShell,
      activityRunStatus: "running" as const,
      activityRunStartedAt: v2ThreadShell.updatedAt,
      currentStep: {
        itemType: "command_execution",
        running: true,
        detail: "private-command",
        startedAt: v2ThreadShell.updatedAt,
        lastCommandUpdateAt: DateTime.formatIso(DateTime.makeUnsafe(current - 15 * 60_000)),
      },
      latestVisibleMessage: {
        id: MessageId.make("answer"),
        role: "assistant" as const,
        text: "private reply",
        updatedAt: DateTime.makeUnsafe(current - 32 * 60_000),
      },
    };
    expect(workStatusLines(shell, current)).toEqual([
      "Running a command · started 38h 24m ago",
      "Last command update 15m ago",
      "Last reply 32m ago",
    ]);
    expect(workStatusLines({ ...shell, currentStep: null }, current)[0]).toBe("Quiet 32m");
    expect(workStatusLines({ ...shell, activityRunStatus: null }, current)).toEqual([]);
    const noStep = { ...shell, currentStep: null, latestVisibleMessage: null };
    expect(workStatusLines(noStep, now + 20_000)).toEqual(["Waiting for a progress update"]);
    expect(
      workStatusLines(
        {
          ...noStep,
          latestVisibleMessage: {
            ...shell.latestVisibleMessage,
            updatedAt: v2ThreadShell.updatedAt,
          },
        },
        now + 20_000,
      ),
    ).toEqual(["Last reply just now"]);
  });

  it("uses plain words and never the command, file or tool", () => {
    expect(sessionBoxStepText("reading", { itemType: "command_execution" })).toBe("Reading files");
    expect(sessionBoxStepText("remote", { itemType: "command_execution" })).toBe(
      "Working on another computer",
    );
    expect(sessionBoxStepText("editing", { itemType: "file_change" })).toBe("Editing files");
    expect(sessionBoxStepText("thinking", null)).toBe("Thinking");
  });

  it("names the steps that are not commands for what they are", () => {
    expect(sessionBoxStepText("browsing", { itemType: "web_search" })).toBe("Searching the web");
    expect(sessionBoxStepText("thinking", { itemType: "compaction" })).toBe("Compacting the chat");
    expect(sessionBoxStepText("running", { itemType: "dynamic_tool" })).toBe("Using a tool");
    expect(sessionBoxStepText("reading", { itemType: "dynamic_tool" })).toBe("Reading files");
  });
});

it("shows a chat that is about to try again by itself as working, and as failed once it gave up", () => {
  const thread = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    title,
    status: "failed",
    latestRunId: RunId.make("run-retry"),
    lastErrorClass: "transport_error",
  });
  const present = (retryAt?: string) =>
    presentSessionBoxCached(
      { ...thread, runtime: { ...thread.runtime!, ...(retryAt ? { retryAt } : {}) } },
      { now, unseen: false },
    );
  expect(present("2026-12-24T20:00:00.000Z")).toMatchObject({
    tone: "working",
    mascot: "working",
    reason: null,
  });
  // Opened or not: a red box that only gave its age did not say why it is red.
  expect(present()).toMatchObject({
    tone: "failed",
    mascot: "failed",
    status: "Failed",
    statusShort: "Failed",
  });
});

describe("a working chat that reports its stages", () => {
  const progress = (
    stages: ReadonlyArray<{ title: string; status: "done" | "active" | "pending" }>,
  ) => ({
    source: "report" as const,
    startedAt: now - 60_000,
    reportedAt: now,
    stages,
    updates: [],
  });
  const working = (liveProgress?: ReturnType<typeof progress>) =>
    presentSessionBoxCached(
      presentThreadShell(environmentId, {
        ...v2ThreadShell,
        title,
        status: "running",
        latestRunId: RunId.make("run-stages"),
        activeRunId: RunId.make("run-stages"),
        ...(liveProgress ? { liveProgress } : {}),
      }),
      { now, unseen: false },
    );

  it("shows the stage it is on instead of its latest step", () => {
    expect(working().status).toBe("Thinking");
    expect(
      working(
        progress([
          { title: "Read the code", status: "done" },
          { title: "Draw the phone cards", status: "active" },
          { title: "Take screenshots", status: "pending" },
        ]),
      ).status,
    ).toBe("Draw the phone cards");
  });

  it("falls back to the step when no stage is active", () => {
    expect(working(progress([{ title: "Read the code", status: "done" }])).status).toBe("Thinking");
  });
});

describe("session box presentation cache", () => {
  it("keeps paintings through activity and respects creation order and preferred faces", () => {
    const first = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      boxFace: "topic-mobile-3",
    });
    const second = {
      ...first,
      id: ThreadId.make("second"),
      createdAt: "2026-07-01T00:00:00.000Z",
    };
    const original = sessionBoxFacesFor([first, second]);
    expect(original.get(first.id)).toBe("topic-mobile-3");
    expect(original.get(second.id)).not.toBe("topic-mobile-3");
    const active = { ...second, updatedAt: "2026-08-01T00:00:00.000Z" };
    expect(sessionBoxFacesFor([first, active])).toBe(original);
    // Reordering the same chat set reuses the cached face map.
    expect(sessionBoxFacesFor([active, first])).toBe(original);
    const earlier = { ...second, createdAt: "2026-05-01T00:00:00.000Z" };
    expect(sessionBoxFacesFor([first, earlier]).get(second.id)).toBe("topic-mobile-3");
    const picked = { ...earlier, source: { ...earlier.source, boxFace: "topic-mobile-2" } };
    expect(sessionBoxFacesFor([first, picked]).get(second.id)).toBe("topic-mobile-2");
    const archived = { ...second, archivedAt: "2026-08-02T00:00:00.000Z" };
    const subagent = {
      ...second,
      id: ThreadId.make("sub"),
      lineage: {
        rootThreadId: first.id,
        parentThreadId: first.id,
        relationshipToParent: "subagent" as const,
      },
    };
    expect(sessionBoxFaceThreads([first, archived, subagent])).toEqual([first]);
  });

  it("keeps the same labels through a reorder and counts each duplicate title", () => {
    const thread = presentThreadShell(environmentId, { ...v2ThreadShell, title });
    const present = (titles: string[]) =>
      presentSessionBoxCached(thread, {
        now,
        compact: true,
        unseen: false,
        siblingShare: sessionBoxSiblingShare(titles),
      });
    const original = present([title, "Show projects", "Show projects"]);
    expect(present(["Show projects", title, "Show projects"])).toBe(original);
    expect(present(["Show projects", title, title])).not.toBe(original);
    expect(sessionBoxSiblingShare(["project\nproject", "test"]).get("project")).toBe(0.5);
    expect(sessionBoxSiblingShare(["project", "project\ntest"]).get("project")).toBe(1);
  });

  it("keeps the Board's boxes while the chat list beside it names its own", () => {
    const thread = presentThreadShell(environmentId, { ...v2ThreadShell, title });
    const box = (compact: boolean, titles: string[]) =>
      presentSessionBoxCached(thread, {
        now,
        compact,
        unseen: false,
        siblingShare: sessionBoxSiblingShare(titles),
      });
    const board = [title, "Show projects", "Settled long ago"];
    const list = [title, "Show projects"];
    const onBoard = box(false, board);
    const inList = box(true, list);
    // An update arrives, and both work out their boxes again.
    expect(box(false, board)).toBe(onBoard);
    expect(box(true, list)).toBe(inList);
    // One of them reorders; the other notices nothing.
    expect(box(true, ["Show projects", title])).toBe(inList);
    expect(box(false, board)).toBe(onBoard);
  });

  it("replaces cached work with connection state while preserving requests and failures", () => {
    const thread = presentThreadShell(environmentId, { ...v2ThreadShell, title });
    const base = presentSessionBoxCached(thread, { now, unseen: false });
    const working = {
      ...base,
      tone: "working" as const,
      activity: "thinking" as const,
      since: "2026-01-01T00:00:00Z",
      mascot: "working" as const,
    };
    expect(sessionBoxConnectionPresentation(working, "reconnecting")).toMatchObject({
      status: "Reconnecting",
      statusShort: "Reconnecting",
      tone: "quiet",
      activity: null,
      since: null,
      badge: null,
      mascot: "idle",
    });
    expect(sessionBoxConnectionPresentation(working, "connected")).toBe(working);
    expect(sessionBoxConnectionPresentation(working, "connected", true)).toMatchObject({
      status: "Checking connection…",
      connectionStatus: "checking",
    });
    const asking = { ...working, tone: "asking" as const };
    expect(sessionBoxConnectionPresentation(asking, "offline")).toBe(asking);
    const failed = { ...base, tone: "failed" as const, activity: null };
    expect(sessionBoxConnectionPresentation(failed, "offline")).toBe(failed);
  });

  it("keeps a chat that worked a moment ago first when its computer goes away", () => {
    const chat = (change: Partial<typeof v2ThreadShell>) => {
      const thread = presentThreadShell(environmentId, { ...v2ThreadShell, title, ...change });
      return {
        box: sessionBoxConnectionPresentation(
          presentSessionBoxCached(thread, { now, unseen: false }),
          "offline",
        ),
        updatedAt: thread.updatedAt,
      };
    };
    const ago = (hours: number) => DateTime.makeUnsafe(now - hours * 3_600_000);
    const working = chat({
      status: "running",
      latestRunId: RunId.make("run-now"),
      activeRunId: RunId.make("run-now"),
      latestRunCompletedAt: null,
      updatedAt: ago(0.1),
      latestUserMessageAt: ago(0.1),
    });
    const yesterday = chat({
      latestRunId: RunId.make("run-yesterday"),
      latestRunCompletedAt: ago(23),
      updatedAt: ago(23),
      latestUserMessageAt: ago(23),
    });
    expect(working.box).toMatchObject({ status: "Offline", tone: "quiet" });
    expect([yesterday, working].sort(compareSessionBoxes)).toEqual([working, yesterday]);
  });

  it("stands with the working chats while the chat's own subagents or monitors still run", () => {
    const runId = RunId.make("run-held");
    const held = {
      ...v2ThreadShell,
      title,
      latestRunId: runId,
      latestRunCompletedAt: v2ThreadShell.updatedAt,
      status: "completed" as const,
      replyAttention: "decision" as const,
      pendingBackgroundTasks: [{ taskId: "subagent", kind: "subagent" as const }],
    };
    const box = (shell: OrchestrationV2ThreadShell) =>
      presentSessionBoxCached(presentThreadShell(environmentId, shell), { now, unseen: true });
    expect(resolveChatStatus(presentThreadShell(environmentId, held))).toBe("waiting");
    expect(box(held)).toMatchObject({
      status: "1 subagent running",
      statusShort: "Waiting",
      reason: null,
    });
    expect(sessionBoxGroup(box(held), false)).toBe("working");
    expect(sessionBoxGroup(box(held), true)).toBe("needsYou");
    const watching = {
      ...held,
      pendingBackgroundTasks: [{ taskId: "log", kind: "monitor" as const }],
    };
    expect(box(watching)).toMatchObject({ status: "Waiting on 1 monitor" });
    expect(sessionBoxGroup(box(watching), false)).toBe("working");
    const timer = {
      taskId: "t",
      kind: "background_task" as const,
      wakeAt: "2026-07-28T22:00:00.000Z",
    };
    expect(box({ ...held, pendingBackgroundTasks: [timer] }).status).toMatch(
      /^Waiting on a timer · \d/,
    );
    const pullRequest = {
      taskId: "pull-request-watch:github.com/acme/app#7",
      description: "Watching pull request #7",
      kind: "monitor" as const,
    };
    // Its work is done; the pull request may stay open for days.
    const watched = box({ ...held, pendingBackgroundTasks: [pullRequest] });
    expect(watched.status).toBe("Watching pull request #7");
    expect(sessionBoxGroup(watched, false)).toBe("recent");
    const both = {
      ...held,
      pendingBackgroundTasks: [...watching.pendingBackgroundTasks, pullRequest],
    };
    expect(sessionBoxGroup(box(both), false)).toBe("working");
    const done = box({ ...held, pendingBackgroundTasks: [] });
    expect(done).toMatchObject({ status: "Results", reason: "results" });
    expect(sessionBoxGroup(done, false)).toBe("recent");
    // A usage limit paused them all: nothing is done yet, and they go on by themselves.
    const usageLimitPause = { resetAt: "2026-07-28T22:00:00.000Z", planName: "Codex" };
    const paused = box({
      ...held,
      longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 0 },
      pendingBackgroundTasks: [{ taskId: "a", kind: "subagent" as const, usageLimitPause }],
    });
    expect(paused.status).toMatch(/^1 subagent paused until \d/);
    expect(paused).toMatchObject({ statusShort: "Waiting", reason: null });
    expect(sessionBoxGroup(paused, false)).toBe("working");
    const pausedThread = presentThreadShell(environmentId, {
      ...held,
      pendingBackgroundTasks: [{ taskId: "a", kind: "subagent", usageLimitPause }],
    });
    expect(
      presentSessionBoxCached(pausedThread, { now, unseen: true, formatClockTime: () => "22:00" })
        .status,
    ).toBe("1 subagent paused until 22:00");
    // The team says more than the log it also watches.
    const pausedAndWatching = box({
      ...held,
      longRunningWork: { monitorCount: 1, backgroundTaskCount: 0, runningSubagentCount: 0 },
      pendingBackgroundTasks: [
        { taskId: "a", kind: "subagent" as const, usageLimitPause },
        ...watching.pendingBackgroundTasks,
      ],
    });
    expect(pausedAndWatching.status).toBe(paused.status);
    const message = { runId, since: "2026-07-28T12:00:00.000Z" };
    const stopped = {
      ...held,
      longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 0 },
      pendingBackgroundTasks: [{ taskId: "a", kind: "subagent" as const, held: message }],
    };
    expect(box(stopped).status).toBe("1 message held");
    // Its computer is away: nobody knows whether they still run.
    expect(sessionBoxGroup(sessionBoxConnectionPresentation(box(held), "offline"), false)).toBe(
      "recent",
    );
  });

  it("says when an open turn does nothing now, in the chat list's words, and keeps it with the working", () => {
    const at = (minutes: number) => DateTime.makeUnsafe(now - minutes * 60_000);
    const box = (fields: object) =>
      presentSessionBoxCached(
        presentThreadShell(environmentId, {
          ...v2ThreadShell,
          title,
          status: "running",
          activeRunId: RunId.make("run-open"),
          activityRunStatus: "running",
          activityRunStartedAt: at(40),
          currentStep: {
            itemType: "command_execution",
            detail: "vp test",
            running: true,
            startedAt: at(1),
          },
          ...fields,
        } as OrchestrationV2ThreadShell),
        { now, unseen: false },
      );
    expect(box({}).status).toBe("Running tests");
    // Its folder is still being made: nobody thinks yet.
    const preparing = { activityRunStatus: "preparing", currentStep: null };
    expect(box(preparing).status).toBe("Starting work");
    const waiting = box({
      turnWait: { since: DateTime.formatIso(at(30)), subagents: 3 },
      liveProgress: {
        reportedAt: now,
        stages: [{ title: "Draw it", status: "active" }],
        updates: [],
      },
    });
    expect(waiting).toMatchObject({
      status: "Waiting on 3 subagents",
      statusShort: "Waiting",
      since: DateTime.formatIso(at(30)),
    });
    const failedOnce = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      title,
      status: "failed",
      latestRunId: RunId.make("run-retry"),
      lastErrorClass: "provider_error",
    });
    const since = DateTime.formatIso(at(70));
    const offline = box({
      status: "failed",
      latestRunId: RunId.make("run-away"),
      activityRunStatus: null,
      activeRunId: null,
      currentStep: null,
      providerRetryAt: DateTime.formatIso(at(69)),
      turnWait: { connection: true, since },
    });
    expect(offline).toMatchObject({ status: "Waiting for connection", since, activity: "waiting" });
    const retryAt = DateTime.formatIso(at(-2));
    const retrying = presentSessionBoxCached(
      { ...failedOnce, runtime: { ...failedOnce.runtime!, retryAt } },
      { now, unseen: false },
    );
    expect(retrying.since).toBeNull();
    expect(retrying.status).toMatch(/^Trying again at /);
    expect(retrying.status).not.toContain("ET");
    const viewer24Hour = presentSessionBoxCached(
      { ...failedOnce, runtime: { ...failedOnce.runtime!, retryAt } },
      { now, unseen: false, formatClockTime: () => "04:46" },
    );
    expect(viewer24Hour.status).toBe("Trying again at 04:46");
    const step = {
      itemType: "command_execution",
      detail: "vp test",
      running: false,
      startedAt: at(22),
    };
    const quiet = box({ currentStep: step, updatedAt: at(20) });
    expect(quiet).toMatchObject({ status: "Quiet 20m", since: null });
    for (const one of [waiting, retrying, quiet])
      expect(sessionBoxGroup(one, false)).toBe("working");
  });

  it("says that a chat waits for a key, not that it has a question", () => {
    const waitingOn = (requestId: string) =>
      presentSessionBoxCached(
        presentThreadShell(environmentId, {
          ...v2ThreadShell,
          title,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make(requestId),
            kind: "user_input",
            createdAt: v2ThreadShell.updatedAt,
          },
        }),
        { now, unseen: false },
      );
    expect(waitingOn("turn-item:secret-request:thread-1:deploy-token")).toMatchObject({
      status: "Needs a key",
      statusShort: "Needs a key",
      reason: "secret",
      tone: "asking",
    });
    expect(waitingOn("request-1")).toMatchObject({
      status: "Question",
      reason: "question",
      tone: "asking",
    });
  });

  it("updates age and attention on a clock tick while keeping the chat's name", () => {
    const thread = presentThreadShell(environmentId, { ...v2ThreadShell, title });
    const context = { now, unseen: false, compact: true };
    const before = presentSessionBoxCached(thread, context);
    expect(presentSessionBoxCached(thread, { ...context })).toBe(before);
    const after = presentSessionBoxCached(thread, { ...context, now: now + 7_200_000 });
    expect(after.status).not.toBe(before.status);
    expect(after.label).toBe(before.label);
    expect(after.topic).toBe(before.topic);
    expect(after.face).toBe(before.face);
    expect(after.label).toBe(sessionBoxName(title, { maxChars: 28 }).label);
  });

  it("counts only full units of a finished chat's age, like the chat list beside it", () => {
    const thread = presentThreadShell(environmentId, { ...v2ThreadShell, title });
    const ageAfter = (minutes: number) =>
      presentSessionBoxCached(thread, { now: now + minutes * 60_000, unseen: false }).status;
    expect(ageAfter(0.9)).toBe("just now");
    expect(ageAfter(43.8)).toBe("43m ago");
    expect(ageAfter(105)).toBe("1h ago");
    expect(ageAfter(23 * 60 + 59)).toBe("23h ago");
    expect(ageAfter(47 * 60)).toBe("1d ago");
  });

  it("recomputes the label when the surrounding titles or compact size change", () => {
    const thread = presentThreadShell(environmentId, { ...v2ThreadShell, title });
    const siblingShare = new Map([
      ["repository", 1],
      ["browser", 1],
      ["rendering", 1],
    ]);
    const compact = presentSessionBoxCached(thread, { now, unseen: false, compact: true });
    const grouped = presentSessionBoxCached(thread, {
      now,
      unseen: false,
      compact: true,
      siblingShare,
    });
    expect(grouped.label).toBe(sessionBoxName(title, { maxChars: 28, siblingShare }).label);
    const full = presentSessionBoxCached(thread, {
      now,
      unseen: false,
      compact: false,
      siblingShare,
    });
    expect(full.label).toBe(sessionBoxName(title, { siblingShare }).label);
    expect(presentSessionBoxCached(thread, { now, unseen: false, compact: true }).label).toBe(
      compact.label,
    );
  });

  it("uses a renamed chat and server-provided label immediately", () => {
    const thread = presentThreadShell(environmentId, { ...v2ThreadShell, title });
    presentSessionBoxCached(thread, { now, unseen: false });
    const renamed = { ...thread, title: "Keyboard navigation" };
    expect(presentSessionBoxCached(renamed, { now, unseen: false }).label).toBe(
      "Keyboard navigation",
    );
    const named = { ...renamed, source: { ...renamed.source, boxName: "Navigation" } };
    expect(presentSessionBoxCached(named, { now, unseen: false }).label).toBe("Navigation");
  });
});
