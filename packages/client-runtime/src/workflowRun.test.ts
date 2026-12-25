import {
  ProjectId,
  ThreadId,
  WorkflowId,
  WorkflowNodeId,
  type WorkflowAgentNode,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowRunAgent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  agentChatTarget,
  currentWorkflowAgents,
  findWorkflowAgent,
  formatElapsed,
  isRunLive,
  selectedWorkflowAgent,
  workflowAgentActions,
  workflowAgentsNeedingYou,
  workflowNeedsLabel,
  workflowRunAgainRequest,
  workflowRunBoxes,
} from "./workflowRun.ts";

const lead = WorkflowNodeId.make("lead");
const workers = WorkflowNodeId.make("workers");

const agent = (
  id: string,
  nodeId: WorkflowNodeId,
  slot: number,
  extra: Partial<WorkflowRunAgent> = {},
): WorkflowRunAgent => ({
  nodeId,
  slot,
  threadId: ThreadId.make(id),
  parentThreadId: nodeId === lead ? null : ThreadId.make("t-lead"),
  title: id,
  model: "gpt-6.1-sol",
  status: "running",
  startedAt: "2026-11-06T00:00:00.000Z",
  completedAt: null,
  ...extra,
});

describe("selectedWorkflowAgent", () => {
  const agents = [
    agent("t-lead", lead, 0),
    agent("t-w1", workers, 0),
    agent("t-w2", workers, 1, { status: "failed" }),
  ];

  it("picks the only agent of a one-agent box", () => {
    expect(selectedWorkflowAgent(agents, { nodeId: lead, threadId: null })?.threadId).toBe(
      "t-lead",
    );
  });

  it("waits for a pick in a box with several agents", () => {
    expect(selectedWorkflowAgent(agents, { nodeId: workers, threadId: null })).toBeNull();
    expect(
      selectedWorkflowAgent(agents, { nodeId: workers, threadId: ThreadId.make("t-w2") })?.title,
    ).toBe("t-w2");
  });

  it("follows Retry to the newest attempt in the slot", () => {
    const retried = [
      ...agents,
      agent("t-w2b", workers, 1, { status: "pending", retryOf: ThreadId.make("t-w2") }),
      agent("t-w2c", workers, 1, { status: "running", retryOf: ThreadId.make("t-w2b") }),
    ];
    expect(
      selectedWorkflowAgent(retried, { nodeId: workers, threadId: ThreadId.make("t-w2") })
        ?.threadId,
    ).toBe("t-w2c");
    expect(currentWorkflowAgents(retried).map((entry) => entry.threadId)).toEqual([
      "t-lead",
      "t-w1",
      "t-w2c",
    ]);
    expect(findWorkflowAgent(retried, ThreadId.make("t-w2b"))?.threadId).toBe("t-w2c");
    expect(findWorkflowAgent(retried, ThreadId.make("gone"))).toBeNull();
  });

  it("drops a pick that left the box", () => {
    expect(
      selectedWorkflowAgent(agents, { nodeId: workers, threadId: ThreadId.make("gone") }),
    ).toBeNull();
  });
});

describe("workflowAgentsNeedingYou", () => {
  it("lists agents with an open card, skipping replaced attempts", () => {
    const agents = [
      agent("Planner", lead, 0, { needs: "approval" }),
      agent("Worker 1", workers, 0),
      agent("Worker 2", workers, 1, { needs: "input", status: "failed" }),
      agent("Worker 2b", workers, 1, { needs: "input", retryOf: ThreadId.make("Worker 2") }),
    ];
    const needing = workflowAgentsNeedingYou(agents);
    expect(needing.map(workflowNeedsLabel)).toEqual(["Planner · approval", "Worker 2b · input"]);
  });
});

describe("workflowAgentActions", () => {
  it("offers Stop while live, Retry once settled, Steer only mid-turn", () => {
    expect(workflowAgentActions({ status: "pending" })).toEqual({
      steer: false,
      stop: true,
      retry: false,
    });
    expect(workflowAgentActions({ status: "waiting" })).toEqual({
      steer: true,
      stop: true,
      retry: false,
    });
    expect(workflowAgentActions({ status: "interrupted" })).toEqual({
      steer: false,
      stop: false,
      retry: true,
    });
    expect(workflowAgentActions({ status: "planned" })).toEqual({
      steer: false,
      stop: false,
      retry: false,
    });
  });
});

describe("agentChatTarget", () => {
  const tower = (environmentId: string) => environmentId === "env-tower";
  const local = { threadId: ThreadId.make("t-1") };

  it("opens local agents in this environment", () => {
    expect(agentChatTarget(local, "env-mac", tower)).toEqual({
      kind: "app",
      environmentId: "env-mac",
      threadId: "t-1",
    });
  });

  it("opens a remote agent in the app when its environment is connected", () => {
    const agent = { ...local, threadLink: "https://tower.example/env-tower/t%3A2" };
    expect(agentChatTarget(agent, "env-mac", tower)).toEqual({
      kind: "app",
      environmentId: "env-tower",
      threadId: "t:2",
    });
  });

  it("falls back to the web link, and never to a non-web one", () => {
    const remote = { ...local, threadLink: "https://other.example/env-x/t-2" };
    expect(agentChatTarget(remote, "env-mac", tower)).toEqual({
      kind: "web",
      url: "https://other.example/env-x/t-2",
    });
    const known = { ...local, threadLink: "https://tower.example/env-tower/t-2" };
    expect(agentChatTarget(known, "env-mac", () => false)).toEqual({
      kind: "web",
      url: "https://tower.example/env-tower/t-2",
    });
    const script = { ...local, threadLink: "javascript:alert(1)" };
    expect(agentChatTarget(script, "env-mac", tower).kind).toBe("app");
    const broken = { ...local, threadLink: "https://tower.example/%E0%A4%A/t-2" };
    expect(agentChatTarget(broken, "env-mac", tower)).toEqual({
      kind: "web",
      url: "https://tower.example/%E0%A4%A/t-2",
    });
  });
});

describe("formatElapsed", () => {
  it("reads like a stopwatch", () => {
    expect(formatElapsed(42_000)).toBe("42s");
    expect(formatElapsed(185_000)).toBe("3m 05s");
    expect(formatElapsed(3_720_000)).toBe("1h 02m");
  });
});

describe("workflowRunBoxes", () => {
  it("lists the lead first, then each box's newest attempts by slot, and boxes not started", () => {
    const later = WorkflowNodeId.make("later");
    const box = (id: WorkflowNodeId) => ({ kind: "agent", id }) as WorkflowAgentNode;
    const note = { kind: "note", id: WorkflowNodeId.make("note") } as WorkflowNode;
    const run = {
      snapshot: {
        rootNodeId: lead,
        nodes: [box(workers), note, box(later), box(lead)],
      } as unknown as WorkflowDefinition,
      agents: [
        agent("Worker 2", workers, 1),
        agent("Worker 1", workers, 0),
        agent("Planner", lead, 0),
        agent("Worker 2b", workers, 1, { retryOf: ThreadId.make("Worker 2") }),
      ],
    };
    expect(
      workflowRunBoxes(run).map(({ node, agents }) => [node.id, agents.map((a) => a.title)]),
    ).toEqual([
      ["lead", ["Planner"]],
      ["workers", ["Worker 1", "Worker 2b"]],
      ["later", []],
    ]);
  });
});

describe("isRunLive", () => {
  it("keeps a run that waits for you or is still starting cancellable", () => {
    const all = ["starting", "running", "waiting", "completed", "failed", "cancelled"] as const;
    expect(all.filter(isRunLive)).toEqual(["starting", "running", "waiting"]);
  });
});

it("runs a workflow again where the first run worked", () => {
  const run = { workflowId: WorkflowId.make("wf") };
  expect(workflowRunAgainRequest(run, "Once more", ProjectId.make("app"))).toEqual({
    workflowId: "wf",
    task: "Once more",
    projectId: "app",
  });
  expect(workflowRunAgainRequest(run, "Once more", undefined)).toEqual({
    workflowId: "wf",
    task: "Once more",
  });
});
