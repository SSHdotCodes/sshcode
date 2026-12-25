import { describe, expect, it } from "vite-plus/test";
import {
  RunId,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentWorkflow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  currentSubagent,
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "./subagentRuntime.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

type ProjectedSubagent = Parameters<typeof projectedSubagentsToRuntime>[0][number];

function subagent(overrides: Partial<ProjectedSubagent> = {}): ProjectedSubagent {
  return {
    id: "coordinator",
    title: "probe",
    prompt: "export const meta = …",
    model: "claude-opus-5[1m]",
    status: "running" satisfies OrchestrationV2Subagent["status"],
    result: null,
    startedAt: at("2026-08-01T10:00:00.000Z"),
    completedAt: null,
    updatedAt: at("2026-08-01T10:00:05.000Z"),
    ...overrides,
  };
}

const member = (
  overrides: Partial<OrchestrationV2SubagentWorkflow["agents"][number]> = {},
): OrchestrationV2SubagentWorkflow["agents"][number] => ({
  index: 1,
  label: "alpha:one",
  state: "running",
  phaseIndex: 1,
  phaseTitle: "Alpha",
  ...overrides,
});

const groupsOf = (subagents: ReadonlyArray<ProjectedSubagent>) =>
  deriveWorkflowGroups(projectedSubagentsToRuntime(subagents));

describe("projectedSubagentsToRuntime workflow expansion", () => {
  it("leaves a plain subagent flat", () => {
    const [agent, ...rest] = projectedSubagentsToRuntime([subagent()]);
    expect(rest).toEqual([]);
    expect(agent?.kind).toBe("subagent");
    expect(agent?.phases).toEqual([]);
  });

  it("projects a coordinator plus one row per member", () => {
    const rows = projectedSubagentsToRuntime([
      subagent({
        workflow: {
          name: "probe-wf",
          phases: [
            { index: 1, title: "Alpha" },
            { index: 2, title: "Beta" },
          ],
          agents: [member(), member({ index: 2, label: "alpha:two", state: "queued" })],
          totalTokens: 1000,
        },
      }),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["workflow", "workflow_agent", "workflow_agent"]);
    expect(rows[0]?.workflowName).toBe("probe-wf");
    expect(rows[0]?.usage?.totalTokens).toBe(1000);
    expect(rows[1]).toMatchObject({
      id: "coordinator:agent:1",
      title: "alpha:one",
      parentAgentId: "coordinator",
      phaseIndex: 1,
      phaseTitle: "Alpha",
      status: "running",
    });
    // A queued member is not started work: it must not report an elapsed clock.
    expect(rows[2]?.status).toBe("pending");
    expect(rows[2]?.startedAt).toBeNull();
  });

  it("derives a settled member's end from its reported duration", () => {
    const [, settled] = projectedSubagentsToRuntime([
      subagent({
        workflow: {
          phases: [],
          agents: [
            member({
              state: "completed",
              startedAt: Date.UTC(2026, 7, 1, 10, 0, 0),
              durationMs: 1500,
              totalTokens: 71_141,
              toolCalls: 3,
              prompt: "Reply with exactly: A1",
              result: "A1",
            }),
          ],
        },
      }),
    ]);
    expect(settled?.status).toBe("completed");
    expect(settled?.completedAt).toBe("2026-08-01T10:00:01.500Z");
    expect(settled?.result).toBe("A1");
    // The prompt stays on progress so the detail view can show both halves.
    expect(settled?.progress).toBe("Reply with exactly: A1");
    expect(settled?.usage).toEqual({ totalTokens: 71_141, toolUses: 3, durationMs: 1500 });
  });

  it.each(["completed", "cancelled", "failed"] as const)(
    "settles unfinished members when the coordinator is %s",
    (status) => {
      const groups = groupsOf([
        subagent({
          status,
          completedAt: at("2026-08-01T10:00:09.000Z"),
          workflow: {
            phases: [],
            agents: [
              member(),
              member({ index: 2, state: "queued" }),
              member({ index: 3, state: "completed" }),
            ],
          },
        }),
      ]);
      // The settled run keeps its members reachable under the coordinator.
      expect(groups[0]?.workflow.status).toBe(status);
      const members = groups[0]?.phases.flatMap((phase) => phase.members);
      expect(members?.map((agent) => agent.status)).toEqual([status, status, "completed"]);
      expect(members?.[0]?.completedAt).toBe("2026-08-01T10:00:09.000Z");
    },
  );

  it("surfaces a retried member through the row's activation count", () => {
    const [, retried] = projectedSubagentsToRuntime([
      subagent({ workflow: { phases: [], agents: [member({ attempt: 3 })] } }),
    ]);
    expect(retried?.activationCount).toBe(3);
    expect(retried?.attempt).toBe(3);
  });
});

describe("deriveWorkflowGroups over a dynamic workflow", () => {
  it("groups members under their phases and counts the run", () => {
    const groups = groupsOf([
      subagent({
        workflow: {
          name: "probe-wf",
          phases: [
            { index: 1, title: "Alpha" },
            { index: 2, title: "Beta" },
          ],
          agents: [
            member({ state: "completed" }),
            member({ index: 2, label: "alpha:two", state: "failed" }),
            member({ index: 3, label: "beta:one", phaseIndex: 2, phaseTitle: "Beta" }),
            member({
              index: 4,
              label: "beta:two",
              phaseIndex: 2,
              phaseTitle: "Beta",
              state: "queued",
            }),
          ],
        },
      }),
    ]);
    const group = groups[0];
    expect(group?.phases.map((phase) => [phase.title, phase.state])).toEqual([
      ["Alpha", "done"],
      ["Beta", "running"],
    ]);
    expect(group?.phases.map((phase) => phase.settledCount)).toEqual([2, 0]);
    expect(group?.phases.flatMap((phase) => phase.members)).toHaveLength(4);
    expect(group?.unphasedMembers).toEqual([]);
  });

  it("shows a phase the script only reached at runtime", () => {
    const groups = groupsOf([
      subagent({
        workflow: {
          // The declared plan has not caught up with the member's phase yet.
          phases: [{ index: 1, title: "Alpha" }],
          agents: [
            member({ state: "completed" }),
            member({ index: 2, label: "dynamic:late", phaseIndex: 3, phaseTitle: "Gamma" }),
          ],
        },
      }),
    ]);
    const group = groups[0];
    expect(group?.phases.map((phase) => phase.title)).toEqual(["Alpha", "Gamma"]);
    expect(group?.unphasedMembers).toEqual([]);
  });

  it.each([false, true])("keeps a reported phase title, missing title first=%s", (missingFirst) => {
    const agents = [member({ phaseTitle: "Review" }), member({ index: 2, phaseTitle: undefined })];
    const groups = groupsOf([
      subagent({ workflow: { phases: [], agents: missingFirst ? agents.toReversed() : agents } }),
    ]);
    expect(groups[0]?.phases[0]?.title).toBe("Review");
  });

  it("keeps unphased members with their workflow and excludes unrelated agents", () => {
    const runtime = projectedSubagentsToRuntime([
      subagent({ id: "ordinary" }),
      subagent({
        id: "__proto__",
        workflow: {
          phases: [],
          agents: [member({ phaseIndex: undefined, phaseTitle: undefined })],
        },
      }),
      subagent({ id: "constructor", workflow: { phases: [], agents: [] } }),
      subagent({ id: "orphan", workflow: { phases: [], agents: [member()] } }),
    ]);
    const groups = deriveWorkflowGroups(runtime.filter((agent) => agent.id !== "orphan"));
    expect(groups.map((group) => group.workflow.id)).toEqual(["__proto__", "constructor"]);
    expect(groups[0]?.phases).toEqual([]);
    expect(groups[0]?.unphasedMembers.map((agent) => agent.title)).toEqual(["alpha:one"]);
    expect(groups[1]?.phases).toEqual([]);
    expect(groups[1]?.unphasedMembers).toEqual([]);
  });
});

describe("currentSubagent", () => {
  const [finished] = projectedSubagentsToRuntime([
    subagent({
      status: "completed",
      result: "The first answer",
      completedAt: at("2026-08-01T10:10:00.000Z"),
    }),
  ]);
  const chat = {
    ...v2ThreadShell,
    status: "completed" as const,
    activityRunStatus: null,
    latestRunRequestedAt: at("2026-08-01T10:00:00.000Z"),
  };

  it("keeps the record while its own chat has done nothing since", () => {
    expect(currentSubagent(finished, chat)).toMatchObject({
      status: "completed",
      result: "The first answer",
    });
    expect(currentSubagent(finished, undefined)).toBe(finished);
  });

  it("works again once the user sent it more work, without the earlier answer", () => {
    expect(
      currentSubagent(finished, {
        ...chat,
        status: "running",
        activityRunStatus: "running",
        activityRunStartedAt: at("2026-08-01T11:00:00.000Z"),
        latestRunRequestedAt: at("2026-08-01T11:00:00.000Z"),
      }),
    ).toMatchObject({
      status: "running",
      startedAt: "2026-08-01T11:00:00.000Z",
      completedAt: null,
      result: null,
    });
  });

  it("still works while a failed try is followed by another one by itself", () => {
    const failed = {
      ...chat,
      status: "failed" as const,
      latestRunRequestedAt: at("2026-08-01T11:00:00.000Z"),
      latestRunStartedAt: at("2026-08-01T11:00:01.000Z"),
      latestRunCompletedAt: at("2026-08-01T11:02:00.000Z"),
    };
    expect(currentSubagent(finished, failed)?.status).toBe("failed");
    expect(
      currentSubagent(finished, { ...failed, providerRetryAt: "2026-08-01T11:03:00.000Z" }),
    ).toMatchObject({
      status: "running",
      startedAt: "2026-08-01T11:00:01.000Z",
      completedAt: null,
    });
  });

  it("still works while its task waits on background work after its turn", () => {
    const [working] = projectedSubagentsToRuntime([subagent()]);
    expect(
      currentSubagent(working, { ...chat, latestRunRequestedAt: at("2026-08-01T10:30:00.000Z") })
        ?.status,
    ).toBe("running");
  });

  it("knows a pause that only its own chat recorded", () => {
    const delegated = { resetAt: "2026-08-01T15:00:00.000Z", planName: "Claude" };
    const paused = (autoResume: boolean) =>
      currentSubagent(finished, {
        ...chat,
        limitRecovery: {
          runId: RunId.make("run:limited"),
          resetAt: delegated.resetAt,
          autoResume,
          delegated,
        },
      })?.usageLimitPause;
    expect(paused(true)).toEqual(delegated);
    expect(paused(false)).toBeUndefined();
  });
});
