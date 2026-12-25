import {
  CommandId,
  EnvironmentId,
  OrchestrationV2DispatchCommandError,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  confirmOverviewAction,
  overviewActionCommand,
  overviewActionCopy,
  type OverviewActionFailure,
  type OverviewOfferedAction,
} from "./overviewActions.ts";
import type { StartThreadTurnInput } from "./operations/commands.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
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
    start: vi.fn(async () => AsyncResult.success(undefined)),
    stop: vi.fn(async () => AsyncResult.success(undefined)),
    open: vi.fn(),
    newId: () => `again-${++ids}`,
  };
}
let ids = 0;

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
    ).toBeNull();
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
    ).toBeNull();
    expect(
      await confirmOverviewAction(
        stop,
        { environmentId, shell: v2ThreadShell },
        environmentId,
        commands,
      ),
    ).not.toBeNull();
    expect(commands.stop).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId: stop.threadId, runId, commandId: "overview-action:offer" },
    });
  });

  it("stops a failed turn that is about to be tried again", () => {
    const stop = { ...base, action: "stop", runId } as const;
    const failed = { ...v2ThreadShell, status: "failed", latestRunId: runId } as const;
    expect(
      overviewActionCommand(stop, { ...failed, providerRetryAt: "2026-12-07T03:05:00Z" }, true),
    ).toMatchObject({ type: "stop", input: { runId } });
    expect(overviewActionCommand(stop, failed, true)).toBeNull();
  });

  it("retries the offered failure with the existing Continue command", async () => {
    const retry = { ...base, action: "retry", runId } as const;
    const failed = { ...v2ThreadShell, status: "failed", latestRunId: runId } as const;
    const commands = operations();
    expect(
      await confirmOverviewAction(retry, { environmentId, shell: failed }, environmentId, commands),
    ).toBeNull();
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
    expect(await confirmOverviewAction(base, target, environmentId, commands)).not.toBeNull();
    expect(
      await confirmOverviewAction({ ...base, action: "open" }, target, environmentId, commands),
    ).toBeNull();
    expect(commands.start).not.toHaveBeenCalled();
    expect(commands.stop).not.toHaveBeenCalled();
    expect(commands.open).toHaveBeenCalledExactlyOnceWith(remote, base.threadId);
  });

  /** Every press of one card, against a server that gives these answers in turn. */
  async function pressCard(answers: ReadonlyArray<AtomCommandResult<unknown, unknown>>) {
    const start = vi.fn(async (_command: { input: StartThreadTurnInput }) => {
      const answer = answers[start.mock.calls.length - 1];
      if (answer === undefined) throw new Error("The server had no more answers");
      return answer;
    });
    const reasons: Array<string | null> = [];
    let failure: OverviewActionFailure | null = null;
    while (start.mock.calls.length < answers.length) {
      failure = await confirmOverviewAction(
        base,
        { environmentId, shell: v2ThreadShell },
        environmentId,
        { ...operations(), start },
        failure?.attempt,
      );
      reasons.push(failure?.reason ?? null);
    }
    return { reasons, sent: start.mock.calls.map(([{ input }]) => input.commandId) };
  }
  const refused = (message: string) =>
    AsyncResult.failure(
      Cause.fail(
        new OrchestrationV2DispatchCommandError({
          commandId: CommandId.make("overview-action:offer"),
          commandType: "message.dispatch",
          notAccepted: true,
          message,
        }),
      ),
    );
  const lost = AsyncResult.failure(Cause.fail(new Error("Connection lost")));

  it("goes through when only an earlier press was refused", async () => {
    const { reasons, sent } = await pressCard([refused("Old"), AsyncResult.success(undefined)]);
    expect(reasons).toEqual([null]);
    expect(new Set(sent).size).toBe(2);
  });

  it("says why the server refuses, and every further press is a new command", async () => {
    const { reasons, sent } = await pressCard([refused("Old"), refused("Now"), refused("Later")]);
    expect(reasons).toEqual(["Now", "Later"]);
    expect(new Set(sent).size).toBe(3);
  });

  it("keeps the command when it may have arrived, so nothing is sent twice", async () => {
    expect((await pressCard([lost, lost])).sent).toEqual([
      "overview-action:offer",
      "overview-action:offer",
    ]);
    const { sent } = await pressCard([refused("Old"), lost, lost]);
    expect(sent[2]).toBe(sent[1]);
  });
});
