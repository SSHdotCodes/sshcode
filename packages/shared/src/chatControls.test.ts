import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  codexSleepLabel,
  turnWait,
  turnWaitClock,
  turnWaitLabel,
  QUIET_TURN_AFTER_MS,
  msUntilQuietTurn,
  quietTurnLabel,
  localCalendarDay,
  subagentBackgroundWaitLabel,
  isSubagentOrchestrationTool,
  longRunningFactsForShell,
  type LongRunningStatusInput,
  longRunningStatusLine,
  pinnedWaitingLine,
  subagentsOffConfirmation,
  subagentsToggleNeedsConfirm,
  SUBAGENT_ORCHESTRATION_TOOLS,
} from "./chatControls.ts";

// Activity days follow this machine's clock; pin one that is not New York's.
vi.stubEnv("TZ", "America/Los_Angeles");

/** 2026-11-06 is PST (UTC-8). Midnight in Los Angeles is 08:00 UTC. */
const PST_MIDNIGHT = Date.parse("2026-11-06T08:00:00.000Z");
/** 2026-07-06 is PDT (UTC-7). Midnight in Los Angeles is 07:00 UTC. */
const PDT_MIDNIGHT = Date.parse("2026-07-06T07:00:00.000Z");

describe("local calendar days", () => {
  it("splits standard and daylight-saving midnights", () => {
    expect(localCalendarDay(PST_MIDNIGHT - 1)).toBe("2026-11-05");
    expect(localCalendarDay(PST_MIDNIGHT)).toBe("2026-11-06");
    expect(localCalendarDay(PDT_MIDNIGHT - 1)).toBe("2026-07-05");
    expect(localCalendarDay(PDT_MIDNIGHT)).toBe("2026-07-06");
  });

  it("counts one calendar day once", () => {
    expect(localCalendarDay(PST_MIDNIGHT)).toBe(localCalendarDay(PST_MIDNIGHT + 60 * 60 * 1000));
  });
});

describe("row status lines", () => {
  const now = Date.parse("2026-11-09T06:00:00Z");
  const quiet: LongRunningStatusInput = {
    needsYou: false,
    working: false,
    workingStartedAtMs: null,
    monitorCount: 0,
    backgroundTaskCount: 0,
    runningSubagentCount: 0,
    nextScheduledRunAtMs: null,
    nowMs: now,
    locale: "en-US",
    timeZone: "America/New_York",
  };
  it.each([
    [{ needsYou: true, working: true }, "Needs you"],
    [{ working: true, workingStartedAtMs: now - 18_000 }, "Working 18s"],
    [{ working: true, workingStartedAtMs: now - 12 * 60_000 }, "Working 12m"],
    [{ working: true, workingStartedAtMs: now - 134 * 60_000 }, "Working 2h 14m"],
    [{ working: true }, "Working"],
    [{ working: true, workingStartedAtMs: now + 1000 }, "Working 0s"],
    [{ runningSubagentCount: 1, monitorCount: 2 }, "1 subagent running"],
    [{ runningSubagentCount: 3 }, "3 subagents running"],
    [{ monitorCount: 1, backgroundTaskCount: 2 }, "Waiting on 1 monitor"],
    [{ monitorCount: 2 }, "Waiting on 2 monitors"],
    [{ backgroundTaskCount: 1 }, "Waiting on 1 background task"],
    [{ backgroundTaskCount: 2 }, "Waiting on 2 background tasks"],
    [{ nextScheduledRunAtMs: Date.parse("2026-11-09T10:00:00Z") }, "Next run 5:00 AM"],
    [{ nextScheduledRunAtMs: Date.parse("2026-11-10T10:00:00Z") }, "Next run Tue 5:00 AM"],
    [{ nextScheduledRunAtMs: Date.parse("2026-11-16T10:00:00Z") }, "Next run Nov 16 5:00 AM"],
    [{ nextScheduledRunAtMs: NaN }, null],
    [{}, null],
  ] as const)("formats %j as %s", (facts, expected) => {
    expect(longRunningStatusLine({ ...quiet, ...facts })).toBe(expected);
  });

  // A pin keeps the row out of Long-running, so the row says what it has out.
  it.each([
    [{ monitorCount: 2 }, "Waiting on 2 monitors"],
    [{ runningSubagentCount: 1 }, "1 subagent running"],
    [{ nextScheduledRunAtMs: Date.parse("2026-11-10T10:00:00Z") }, "Next run Tue 5:00 AM"],
    // The row's ordinary status already says these.
    [{ working: true, workingStartedAtMs: now - 18_000, monitorCount: 2 }, null],
    [{ needsYou: true, monitorCount: 2 }, null],
    [{}, null],
  ] as const)("a pinned chat with %j reads %s", (facts, expected) => {
    expect(pinnedWaitingLine({ ...quiet, ...facts })).toBe(expected);
  });

  it("normalizes shell counts and handles older servers and invalid timestamps", () => {
    const base = { runtimeStatus: "running", workingStartedAt: "invalid", nowMs: now };
    expect(longRunningFactsForShell(base)).toMatchObject({
      working: true,
      workingStartedAtMs: null,
      monitorCount: 0,
    });
    const tasks = [{ kind: "monitor" }, { kind: "command" }, { kind: "subagent" }, {}];
    expect(
      longRunningFactsForShell({
        ...base,
        pendingBackgroundTasks: tasks,
        pendingSubagentRequest: "approval",
      }),
    ).toMatchObject({
      needsYou: true,
      monitorCount: 1,
      backgroundTaskCount: 2,
      runningSubagentCount: 1,
    });
    expect(
      longRunningFactsForShell({
        ...base,
        pendingBackgroundTasks: tasks,
        longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 0 },
      }),
    ).toMatchObject({ monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 0 });
  });
});

describe("subagents confirmation", () => {
  it("confirms only when turning the switch off", () => {
    expect(subagentsToggleNeedsConfirm(false)).toBe(true);
    expect(subagentsToggleNeedsConfirm(true)).toBe(false);
  });

  it("names the model and what stays available", () => {
    const copy = subagentsOffConfirmation("Claude Opus");
    expect(copy.question).toBe("Turn off subagents for this chat?");
    expect(copy.detail).toBe(
      "Claude Opus will do all the work itself: no subagents on other models, no council, no SSHCode delegation.",
    );
    expect(copy.secondary).toContain("create_threads");
    expect(copy.secondary).toContain("Claude Code's Agent tool");
    expect(copy.secondary).toContain("page reader");
    expect(copy.secondary).toContain("Codex's own agents");
  });

  it("names the orchestration tools a chat hides", () => {
    expect(SUBAGENT_ORCHESTRATION_TOOLS).toEqual([
      "delegate_task",
      "council",
      "task_status",
      "task_cancel",
      "merge_task",
      "workflow",
    ]);
    expect(isSubagentOrchestrationTool("delegate_task")).toBe(true);
    expect(isSubagentOrchestrationTool("workflow")).toBe(true);
    expect(isSubagentOrchestrationTool("create_threads")).toBe(false);
    expect(isSubagentOrchestrationTool("ask_user")).toBe(false);
  });
});

describe("subagent waiting on its own background work", () => {
  const work = (monitorCount: number, backgroundTaskCount = 0, runningSubagentCount = 0) => ({
    monitorCount,
    backgroundTaskCount,
    runningSubagentCount,
  });

  it("names what a subagent left running once its turn has ended", () => {
    expect(subagentBackgroundWaitLabel({ runtimeStatus: "idle", longRunningWork: work(2) })).toBe(
      "Waiting on 2 monitors",
    );
    expect(subagentBackgroundWaitLabel({ runtimeStatus: null, longRunningWork: work(0, 1) })).toBe(
      "Waiting on 1 background task",
    );
    expect(
      subagentBackgroundWaitLabel({ runtimeStatus: "idle", longRunningWork: work(3, 2, 1) }),
    ).toBe("Waiting on 1 subagent");
  });

  it("keeps the ordinary status while the subagent works or has nothing out", () => {
    expect(
      subagentBackgroundWaitLabel({ runtimeStatus: "running", longRunningWork: work(2) }),
    ).toBeNull();
    expect(
      subagentBackgroundWaitLabel({ runtimeStatus: "idle", longRunningWork: work(0) }),
    ).toBeNull();
    expect(subagentBackgroundWaitLabel({ runtimeStatus: "idle" })).toBeNull();
  });
});

describe("quiet turn label", () => {
  const last = Date.parse("2026-11-14T05:00:00.000Z");

  it("stays silent until the turn has shown nothing for the whole window", () => {
    expect(quietTurnLabel(last, last)).toBeNull();
    expect(quietTurnLabel(last, last + QUIET_TURN_AFTER_MS - 1)).toBeNull();
    expect(msUntilQuietTurn(last, last + QUIET_TURN_AFTER_MS - 1)).toBe(1);
  });

  it("then says how long it has been quiet", () => {
    expect(quietTurnLabel(last, last + QUIET_TURN_AFTER_MS)).toBe("Quiet 15m");
    expect(quietTurnLabel(last, last + 82 * 60_000)).toBe("Quiet 1h 22m");
  });

  it("says nothing when the last activity is unknown", () => {
    expect(quietTurnLabel(null, last)).toBeNull();
    expect(quietTurnLabel(Number.NaN, last)).toBeNull();
  });
});

describe("a running turn that only waits", () => {
  const started = Date.parse("2026-12-17T20:00:00.000Z");
  const step = (
    detail: string,
    overrides: Partial<NonNullable<OrchestrationV2ThreadShell["currentStep"]>> = {},
  ) => ({
    itemType: "dynamic_tool",
    detail,
    startedAt: DateTime.makeUnsafe(started),
    running: true,
    ...overrides,
  });
  const shell = (
    overrides: Partial<Parameters<typeof turnWait>[0]> = {},
  ): Parameters<typeof turnWait>[0] => ({
    activityRunStatus: "running",
    currentStep: step(codexSleepLabel(2_100_000, false)),
    pendingRuntimeRequest: null,
    longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 2 },
    ...overrides,
  });

  it("names the subagents a Codex sleep waits on, with the time left on its timer", () => {
    const wait = turnWait(shell());
    expect(wait).toEqual({ subagents: 2, endsAtMs: started + 2_100_000, sinceMs: started });
    expect(turnWaitLabel(wait!)).toBe("Waiting on 2 subagents");
    expect(turnWaitClock(wait!, started + 60_000)).toBe("34m left");
    expect(turnWaitClock(wait!, started + 2_100_000 - 30_000)).toBe("30s left");
    // Time up: the sleep ends any moment, so it claims no time at all.
    expect(turnWaitClock(wait!, started + 2_100_000)).toBeNull();
  });

  it("says one subagent, and plain Waiting when the count is unknown", () => {
    const one = { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 1 };
    expect(turnWaitLabel(turnWait(shell({ longRunningWork: one }))!)).toBe("Waiting on 1 subagent");
    expect(turnWaitLabel(turnWait(shell({ longRunningWork: undefined }))!)).toBe("Waiting");
  });

  it("reads every sleep length the server labels, and only a running sleep", () => {
    for (const ms of [500, 1000, 2500, 90_000]) {
      const wait = turnWait(shell({ currentStep: step(codexSleepLabel(ms, false)) }));
      expect(wait?.endsAtMs).toBe(started + ms);
    }
    expect(turnWait(shell({ currentStep: step(codexSleepLabel(90_000, true)) }))).toBeNull();
    expect(turnWait(shell({ currentStep: step("Wait 90s", { running: false }) }))).toBeNull();
  });

  it("waits on chats the server found it blocked on, counting up from the wait's start", () => {
    const wait = turnWait(
      shell({
        currentStep: step("mcp__t3-code__t3_thread_wait"),
        blockedOnThreadWait: true,
        longRunningWork: undefined,
      }),
    );
    expect(wait).toEqual({ subagents: 0, endsAtMs: null, sinceMs: started });
    expect(turnWaitLabel(wait!)).toBe("Waiting");
    expect(turnWaitClock(wait!, started + 12 * 60_000)).toBe("12m");
  });

  it("is working again the moment the turn does anything else", () => {
    // A newer step replaces the sleep as the turn's latest: a stale wait never lingers.
    expect(
      turnWait(shell({ currentStep: step("Wait 2100s", { itemType: "command_execution" }) })),
    ).toBeNull();
    expect(
      turnWait(shell({ currentStep: { ...step("npm test"), itemType: "command_execution" } })),
    ).toBeNull();
    expect(turnWait(shell({ currentStep: step("Read file") }))).toBeNull();
    expect(turnWait(shell({ currentStep: null }))).toBeNull();
    // Tool names that only look like a wait are someone else's tool.
    expect(turnWait(shell({ currentStep: step("Wait for deploy 30s") }))).toBeNull();
    expect(turnWait(shell({ currentStep: step("wait 30s") }))).toBeNull();
  });

  it("takes the server's word when it sends one, over the latest step", () => {
    // The server saw real work beside the sleep: working, though the latest step is the sleep.
    expect(turnWait(shell({ turnWait: null }))).toBeNull();
    // A Codex wait for agents, or foreground children: the server names them and their start.
    expect(
      turnWait(
        shell({
          currentStep: step("Wait for 2 agents"),
          turnWait: { since: "2026-12-17T20:00:00.000Z", subagents: 2 },
        }),
      ),
    ).toEqual({ subagents: 2, endsAtMs: null, sinceMs: started });
    expect(turnWait(shell({ turnWait: { until: "2026-12-17T20:35:00.000Z" } }))).toEqual({
      subagents: 0,
      endsAtMs: started + 2_100_000,
      sinceMs: null,
    });
    // Still never over a request for the user.
    const request = {
      id: "request-1",
      kind: "user_input",
      createdAt: DateTime.makeUnsafe(started),
    } as unknown as NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;
    expect(
      turnWait(shell({ turnWait: { subagents: 1 }, pendingRuntimeRequest: request })),
    ).toBeNull();
  });

  it("keeps approvals, questions and turns that are not running in their own states", () => {
    const request = {
      id: "request-1",
      kind: "approval",
      createdAt: DateTime.makeUnsafe(started),
    } as unknown as NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;
    expect(turnWait(shell({ pendingRuntimeRequest: request }))).toBeNull();
    for (const activityRunStatus of ["preparing", "starting", "waiting", null] as const) {
      expect(turnWait(shell({ activityRunStatus }))).toBeNull();
    }
  });
});
