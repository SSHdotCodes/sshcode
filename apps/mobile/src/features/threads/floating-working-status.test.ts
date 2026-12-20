import { describe, expect, it, vi } from "vite-plus/test";
import type { PendingBackgroundWorkItem } from "@t3tools/client-runtime/state/thread-execution";

import { turnWaitLabel } from "@t3tools/shared/chatControls";
import * as DateTime from "effect/DateTime";

import {
  backgroundWorkHasAgentsSheetRows,
  connectionFloatingStatus,
  turnWaitFloatingStatus,
} from "./floating-working-status";

const status = (
  connectionState: Parameters<typeof connectionFloatingStatus>[0]["connectionState"],
  overrides: { connectionError?: string | null; environmentLabel?: string | null } = {},
) =>
  connectionFloatingStatus({
    connectionError: overrides.connectionError ?? null,
    connectionState,
    environmentLabel:
      overrides.environmentLabel === undefined ? "Mac mini" : overrides.environmentLabel,
    onReconnect: () => {},
  });

describe("connectionFloatingStatus", () => {
  it("yields the pill to sync and working state once connected", () => {
    expect(status("connected")).toBeNull();
  });

  it("names the environment it is retrying, and says so only after a failure", () => {
    expect(status("connecting")).toMatchObject({
      tone: "reconnecting",
      label: "Reconnecting to Mac mini…",
    });
    expect(status("reconnecting", { connectionError: "ECONNREFUSED" })).toMatchObject({
      tone: "reconnecting",
      label: "Can't reach Mac mini. Retrying…",
    });
  });

  it("keeps an offline phone or stopped connection quiet and reserves amber for failures", () => {
    expect(status("offline")).toMatchObject({ tone: "offline", label: "You're offline" });
    expect(status("available")).toMatchObject({
      tone: "offline",
      label: "Mac mini is disconnected",
    });
    expect(status("error")).toMatchObject({ tone: "failed", label: "Can't connect to Mac mini" });
    expect(status("unsupported", { connectionError: "Update the app" })).toMatchObject({
      tone: "failed",
      label: "Update needed to connect to Mac mini",
    });
  });

  it("keeps the raw failure out of the one-line pill", () => {
    expect(status("error", { connectionError: "handshake timed out" })).toMatchObject({
      label: "Can't connect to Mac mini",
    });
  });

  it("falls back to a generic name when the environment has no label", () => {
    expect(status("error", { environmentLabel: null })).toMatchObject({
      label: "Can't connect to Environment",
    });
  });

  it("carries the reconnect handler so the pill can trigger it", () => {
    const onReconnect = vi.fn();
    const pill = connectionFloatingStatus({
      connectionError: null,
      connectionState: "offline",
      environmentLabel: "Mac mini",
      onReconnect,
    });
    if (pill?.kind !== "connection") throw new Error("expected a connection pill");
    pill.onPress();
    expect(onReconnect).toHaveBeenCalledOnce();
  });
});

describe("backgroundWorkHasAgentsSheetRows", () => {
  const rosterItem = (kind: PendingBackgroundWorkItem["kind"]): PendingBackgroundWorkItem => ({
    taskId: `task:${kind}`,
    kind,
    label: "dev server",
    childThreadId: undefined,
  });

  it("opens the sheet only for kinds it can show or stop", () => {
    expect(backgroundWorkHasAgentsSheetRows([rosterItem("subagent"), rosterItem("command")])).toBe(
      true,
    );
    expect(backgroundWorkHasAgentsSheetRows([rosterItem("monitor")])).toBe(true);
  });

  it("leaves rosters of only commands or background tasks informational", () => {
    expect(
      backgroundWorkHasAgentsSheetRows([rosterItem("command"), rosterItem("background_task")]),
    ).toBe(false);
    expect(backgroundWorkHasAgentsSheetRows([])).toBe(false);
  });
});

describe("turnWaitFloatingStatus", () => {
  // The same shell the web sidebar's pill reads (Sidebar.logic.test.ts).
  const started = Date.parse("2026-12-17T20:00:00.000Z");
  const shell = (
    overrides: { runningSubagentCount?: number; currentStep?: Record<string, unknown> } = {},
  ) =>
    ({
      activityRunStatus: "running",
      pendingRuntimeRequest: null,
      longRunningWork: {
        monitorCount: 0,
        backgroundTaskCount: 0,
        runningSubagentCount: overrides.runningSubagentCount ?? 2,
      },
      currentStep: {
        itemType: "dynamic_tool",
        detail: "Wait 2100s",
        startedAt: DateTime.makeUnsafe(started),
        running: true,
        ...overrides.currentStep,
      },
    }) as Parameters<typeof turnWaitFloatingStatus>[0];

  it("swaps the working timer for the calm wait, opening the Agents sheet on its subagents", () => {
    const openAgents = vi.fn();
    const status = turnWaitFloatingStatus(shell(), openAgents);
    expect(status).toMatchObject({
      kind: "waiting",
      wait: { subagents: 2, endsAtMs: started + 2_100_000 },
    });
    if (status?.kind !== "waiting") throw new Error("expected a waiting pill");
    expect(turnWaitLabel(status.wait)).toBe("Waiting on 2 subagents");
    status.onPress?.();
    expect(openAgents).toHaveBeenCalledOnce();
    // Nothing to list without subagents: the pill only reports.
    expect(
      turnWaitFloatingStatus(shell({ runningSubagentCount: 0 }), openAgents),
    ).not.toHaveProperty("onPress");
  });

  it("gives the pill back to the working timer once the turn does anything else", () => {
    expect(
      turnWaitFloatingStatus(
        shell({ currentStep: { itemType: "command_execution", detail: "npm test" } }),
        () => {},
      ),
    ).toBeNull();
    expect(turnWaitFloatingStatus(shell({ currentStep: { running: false } }), () => {})).toBeNull();
  });
});
