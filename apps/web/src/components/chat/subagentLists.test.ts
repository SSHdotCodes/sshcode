import { describe, expect, it } from "vite-plus/test";

import { subagentChatState } from "./SubagentChatState";
import { heldRowOrder } from "./useHeldRows";
import { rowWindow } from "./WindowedRows";

describe("rowWindow", () => {
  const keys = Array.from({ length: 1_700 }, (_, index) => `row-${index}`);
  const heightOf = (count: number) => count * 40;

  it("draws a handful of 1,700 rows and keeps the list's full height", () => {
    for (const scrollTop of [0, 10_000, heightOf(1_700) - 400]) {
      const window = rowWindow({
        keys,
        rowHeight: 40,
        heights: new Map(),
        scrollTop,
        viewport: 400,
      });
      const drawn = window.last - window.first;
      expect(drawn).toBeLessThan(40);
      expect(window.first * 40).toBeLessThanOrEqual(scrollTop);
      expect(window.last * 40).toBeGreaterThanOrEqual(scrollTop + 400);
      expect(window.before + heightOf(drawn) + window.after).toBe(heightOf(1_700));
    }
  });

  it("still draws the end when the list got shorter under the scroll position", () => {
    const window = rowWindow({
      keys: keys.slice(0, 50),
      rowHeight: 40,
      heights: new Map(),
      scrollTop: 60_000,
      viewport: 400,
    });
    expect(window.last).toBe(50);
    expect(window.first).toBeLessThan(50);
  });
});

describe("heldRowOrder", () => {
  it("keeps rows where they were, adds new ones at the end and drops deleted ones", () => {
    const keyOf = (row: { readonly id: string }) => row.id;
    const row = (id: string) => ({ id });
    expect(
      heldRowOrder({
        // "a" finished and left the live rows; "c" now needs an answer and moved up.
        rows: [row("c"), row("b"), row("new")],
        all: [row("a"), row("b"), row("c"), row("new")],
        held: ["a", "b", "deleted", "c"],
        keyOf,
      }).map(keyOf),
    ).toEqual(["a", "b", "c", "new"]);
  });
});

describe("subagentChatState", () => {
  const run = {
    runId: "run-1",
    requestedAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:05.000Z",
    completedAt: "2026-01-01T00:12:00.000Z",
    assistantMessageId: null,
  };
  const shell = (status: string, extra: object = {}, request: object | null = null) =>
    ({
      latestRun: { ...run, status },
      runtime: null,
      source: {
        id: "child",
        status,
        lineage: { parentThreadId: "lead", relationshipToParent: "subagent" },
        forkedFrom: { type: "node", nodeId: "node:task" },
        pendingRuntimeRequest: request,
      },
      ...extra,
    }) as never;

  it("puts what it waits on first, then says what the work is doing and since when", () => {
    expect(subagentChatState(shell("running", {}, { id: "r", kind: "command" }))).toMatchObject({
      label: "Needs your approval",
      tone: "needs-you",
    });
    const key = { id: "turn-item:secret-request:child:token", kind: "user_input" };
    expect(subagentChatState(shell("running", {}, key))).toMatchObject({
      label: "Needs a key",
      tone: "needs-you",
    });
    // A plain question is the lead's to answer.
    expect(subagentChatState(shell("running", {}, { id: "q", kind: "user_input" }))).toMatchObject({
      label: "Waiting for the lead’s answer",
      tone: "plain",
    });
    expect(subagentChatState(shell("running"))).toMatchObject({
      label: "Running",
      since: run.startedAt,
      at: null,
    });
    expect(subagentChatState(shell("completed"))).toMatchObject({
      label: "Finished",
      since: null,
      at: run.completedAt,
    });
    expect(
      subagentChatState(shell("completed", { runtime: { waitingOnBackgroundWork: true } })),
    ).toMatchObject({ label: "Waiting", at: null });
    expect(
      subagentChatState(
        shell("completed", {
          runtime: { status: "idle", activeRunId: null, activityStartedAt: null },
          source: {
            id: "nested-lead",
            status: "completed",
            lineage: { parentThreadId: "lead", relationshipToParent: "subagent" },
            forkedFrom: { type: "node", nodeId: "node:task" },
            pendingRuntimeRequest: null,
            backgroundWaitStartedAt: "2026-01-01T00:05:00.000Z",
          },
        }),
      ),
    ).toMatchObject({
      label: "Waiting",
      tone: "plain",
      since: "2026-01-01T00:05:00.000Z",
      at: null,
    });
    expect(subagentChatState(shell("interrupted"))).toMatchObject({ label: "Stopped" });
  });

  it("stops the work clock while the subagent's computer is away and resumes it on return", () => {
    const running = shell("running");
    expect(subagentChatState(running, "reconnecting")).toEqual({
      label: "Reconnecting",
      tone: "plain",
      since: null,
      at: null,
    });
    expect(subagentChatState(running, "connected")).toMatchObject({
      label: "Running",
      since: run.startedAt,
    });
    const waiting = shell("completed", { runtime: { waitingOnBackgroundWork: true } });
    expect(subagentChatState(waiting, "offline")).toMatchObject({ label: "Offline", since: null });
    expect(subagentChatState(shell("completed"), "offline")).toMatchObject({ label: "Finished" });
    const question = shell("running", {}, { id: "r", kind: "command" });
    expect(subagentChatState(question, "offline")).toMatchObject({ label: "Needs your approval" });
  });

  it("keeps a question for the lead open across computers after the turn ends", () => {
    const remote = (pendingRuntimeRequest: { id: string; kind: string } | null) =>
      shell("completed", {
        source: {
          status: "completed",
          activityRunStatus: null,
          creationSource: "mcp",
          lineage: {
            parentThreadId: "lead",
            parentEnvironmentId: "home",
            relationshipToParent: "subagent",
          },
          pendingRuntimeRequest,
        },
      });
    expect(subagentChatState(remote({ id: "q", kind: "user_input" }))).toMatchObject({
      label: "Waiting for the lead’s answer",
      tone: "plain",
      at: null,
    });
    expect(subagentChatState(remote(null))).toMatchObject({
      label: "Finished",
      at: run.completedAt,
    });
  });

  it("shows the delegated limit pause only for the turn that will resume", () => {
    const resetAt = "2026-01-01T01:00:00.000Z";
    const limited = (runId: string, autoResume: boolean) =>
      shell("failed", {
        source: {
          status: "failed",
          limitRecovery: { runId, resetAt, autoResume, delegated: { resetAt, planName: "Plan" } },
        },
      });
    expect(subagentChatState(limited(run.runId, true))).toEqual({
      label: "Paused",
      tone: "plain",
      since: null,
      at: null,
    });
    expect(subagentChatState(limited(run.runId, false))?.label).toBe("Failed");
    expect(subagentChatState(limited("old", true))?.label).toBe("Failed");
  });

  it("calls a failed turn that is about to be tried again by itself running, not failed", () => {
    expect(
      subagentChatState(shell("failed", { runtime: { retryAt: "2026-01-01T00:12:30.000Z" } })),
    ).toMatchObject({ label: "Running", tone: "working", since: run.startedAt, at: null });
    expect(subagentChatState(shell("failed", { runtime: {} }))).toMatchObject({
      label: "Failed",
      at: run.completedAt,
    });
  });
});
