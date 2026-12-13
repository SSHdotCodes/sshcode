import { EnvironmentId, RunId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  confirmOverviewAction,
  overviewActionCommand,
  overviewActionCopy,
  type OverviewOfferedAction,
} from "./overviewActions.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const runId = RunId.make("run");
const base = {
  id: TurnItemId.make("offer"),
  threadId: v2ThreadShell.id,
  title: "Build",
  label: "Send",
  action: "send",
  text: "Run tests",
} satisfies OverviewOfferedAction;

function operations() {
  return {
    start: vi.fn(async () => ({ _tag: "Success" as const })),
    stop: vi.fn(async () => ({ _tag: "Success" as const })),
    open: vi.fn(),
  };
}

describe("confirmOverviewAction", () => {
  it("builds the card from an offer without applying it, then sends exactly the shown text on confirmation", async () => {
    const commands = operations();
    expect(overviewActionCopy(base, false)).toEqual({
      detail: 'Tell Build: "Run tests"',
      label: "Send",
    });
    expect(overviewActionCommand(base, v2ThreadShell, true)?.type).toBe("start");
    expect(commands.start).not.toHaveBeenCalled();
    expect(
      await confirmOverviewAction(
        base,
        { environmentId, shell: v2ThreadShell },
        environmentId,
        commands,
      ),
    ).toBe(true);
    expect(commands.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId,
        input: expect.objectContaining({
          threadId: base.threadId,
          commandId: "overview-action:offer",
          message: expect.objectContaining({ text: "Run tests" }),
        }),
      }),
    );
    expect(overviewActionCopy(base, true).label).toBe("Sent");
  });

  it("stops the offered run and ignores stale stops", async () => {
    const stop = { ...base, action: "stop", runId } as const;
    const shell = { ...v2ThreadShell, status: "running", activeRunId: runId } as const;
    const commands = operations();
    expect(
      await confirmOverviewAction(stop, { environmentId, shell }, environmentId, commands),
    ).toBe(true);
    expect(
      await confirmOverviewAction(
        stop,
        { environmentId, shell: v2ThreadShell },
        environmentId,
        commands,
      ),
    ).toBe(false);
    expect(commands.stop).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId: stop.threadId, runId, commandId: "overview-action:offer" },
    });
  });

  it("retries the offered failure with the existing Continue command", async () => {
    const retry = { ...base, action: "retry", runId } as const;
    const failed = { ...v2ThreadShell, status: "failed", latestRunId: runId } as const;
    const commands = operations();
    expect(
      await confirmOverviewAction(retry, { environmentId, shell: failed }, environmentId, commands),
    ).toBe(true);
    expect(commands.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          continueWorkOfRunId: runId,
          message: expect.objectContaining({ text: "Continue where you left off." }),
        }),
      }),
    );
    expect(
      overviewActionCommand(retry, { ...failed, lastErrorClass: "usage_limit" }, true),
    ).toMatchObject({
      input: { manualContinuationOfRunId: runId },
    });
    expect(
      overviewActionCommand(retry, { ...failed, latestRunId: RunId.make("new") }, true),
    ).toBeNull();
  });

  it("allows Open for a connected remote chat with no remote writes", async () => {
    const commands = operations();
    const target = { environmentId: remote, shell: v2ThreadShell };
    expect(await confirmOverviewAction(base, target, environmentId, commands)).toBe(false);
    expect(
      await confirmOverviewAction({ ...base, action: "open" }, target, environmentId, commands),
    ).toBe(true);
    expect(commands.start).not.toHaveBeenCalled();
    expect(commands.stop).not.toHaveBeenCalled();
    expect(commands.open).toHaveBeenCalledExactlyOnceWith(remote, base.threadId);
  });

  it("reports a rejected command as still offered", async () => {
    const commands = { ...operations(), start: vi.fn(async () => ({ _tag: "Failure" as const })) };
    expect(
      await confirmOverviewAction(
        base,
        { environmentId, shell: v2ThreadShell },
        environmentId,
        commands,
      ),
    ).toBe(false);
  });
});
