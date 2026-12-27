import { describe, expect, it } from "vite-plus/test";

import { workflowLeadLabel } from "./WorkflowLeadLine";
import {
  type EnvironmentRunChats,
  nextRunChats,
  workflowLeadSummary,
} from "./WorkflowRunChatsTracker";

const chats = (...hidden: string[]): EnvironmentRunChats => ({
  hidden: new Set(hidden),
  runs: new Map(),
});

describe("nextRunChats", () => {
  it("keeps a disconnected environment's chats until it leaves the catalog", () => {
    const connected = nextRunChats(
      nextRunChats(new Map(), { environmentId: "mac", chats: chats("a") }),
      { environmentId: "studio", chats: chats("b") },
    );
    // Both machines are still in the catalog, so nothing is dropped.
    const reconnecting = nextRunChats(connected, { keep: new Set(["mac", "studio"]) });
    expect(reconnecting).toBe(connected);

    const removed = nextRunChats(connected, { keep: new Set(["mac"]) });
    expect([...removed.keys()]).toEqual(["mac"]);
    expect(nextRunChats(removed, { keep: new Set() }).size).toBe(0);
  });

  it("replaces an environment's chats with its latest state", () => {
    const first = nextRunChats(new Map(), { environmentId: "mac", chats: chats("a") });
    const next = nextRunChats(first, { environmentId: "mac", chats: chats("b") });
    expect([...(next.get("mac")?.hidden ?? [])]).toEqual(["b"]);
  });
});

describe("workflow lead line", () => {
  const agent = (threadId: string, status: string, extra: Record<string, unknown> = {}) => ({
    nodeId: "worker",
    slot: 0,
    threadId,
    parentThreadId: "lead",
    title: threadId,
    model: null,
    status,
    startedAt: null,
    completedAt: null,
    ...extra,
  });
  const run = {
    id: "run",
    workflowId: "wf",
    snapshot: { name: "NeurIPS repro" },
    task: "t",
    origin: "workflows",
    leadThreadId: "lead",
    status: "running",
    agents: [
      agent("lead", "running"),
      agent("old", "failed"),
      agent("retry", "completed", { retryOf: "old" }),
      agent("asks", "waiting", { needs: "input" }),
      agent("busy", "running"),
      agent("next", "planned"),
    ],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    completedAt: null,
  } as unknown as Parameters<typeof workflowLeadSummary>[0];

  it("summarizes the run without its lead or replaced attempts", () => {
    const summary = workflowLeadSummary(run);
    expect(summary).toMatchObject({ runId: "run", name: "NeurIPS repro", status: "running" });
    expect(summary.agents).toEqual(["completed", "needs", "running", "planned"]);
    expect(workflowLeadLabel(summary)).toBe(
      "Workflow NeurIPS repro: 1 of 4 agents done, 1 need you, 1 working",
    );
    expect(workflowLeadLabel({ ...summary, agents: [] })).toBe("Workflow NeurIPS repro, planning");
    expect(workflowLeadLabel({ ...summary, agents: [], status: "cancelled" })).toBe(
      "Workflow NeurIPS repro, cancelled",
    );
  });

  it("does not announce success for a lead whose required workers never started", () => {
    const summary = workflowLeadSummary({
      ...run,
      status: "completed",
      agents: [],
      diagnostics: [
        {
          nodeId: run.agents[0]!.nodeId,
          kind: "missing",
          threadId: null,
          message: "No workers started.",
        },
      ],
    });
    expect(workflowLeadLabel(summary)).toContain("incomplete");
  });

  it.each(["cancelled", "failed"] as const)(
    "names a %s run even after its first agent starts",
    (status) => {
      const summary = workflowLeadSummary({
        ...run,
        status,
        agents: [run.agents[0]!, { ...run.agents[1]!, status: "interrupted" }],
      });
      const label = workflowLeadLabel(summary);
      expect(label).toContain(status);
      expect(label).toContain("0 of 1 agent done");
    },
  );
});
