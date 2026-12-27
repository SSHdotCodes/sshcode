import { describe, expect, it } from "@effect/vitest";
import { ThreadId, WorkflowEdgeId, WorkflowNodeId } from "@t3tools/contracts";
import {
  rollupWorkflowRun,
  withRunLabels,
  workflowHiddenThreadIds,
} from "@t3tools/shared/workflows";
import { planWorkflowDelegation, precedingResults } from "./delegation.ts";
import { runFixture, selection } from "./fixtures.ts";

describe("workflow delegation policy", () => {
  it("does not use another box's brief when the model conflicts with the named sibling", () => {
    const base = runFixture();
    const run = {
      ...base,
      snapshot: {
        ...base.snapshot,
        nodes: base.snapshot.nodes.map((node) =>
          node.kind === "agent" && node.id === "worker"
            ? { ...node, label: "West dispatch", model: { ...selection, model: "fast" } }
            : node.kind === "agent" && node.id === "helper"
              ? { ...node, label: "West" }
              : node,
        ),
        edges: base.snapshot.edges.map((edge) => ({ ...edge, from: WorkflowNodeId.make("lead") })),
      },
    };
    const plan = (title: string, model?: string) =>
      planWorkflowDelegation(
        run,
        run.leadThreadId,
        { title, task: "Count boxes", ...(model ? { target: { model } } : {}) },
        selection,
      );
    expect(plan("West dispatch")).toHaveProperty("error");
    expect(plan("WEST DISPATCH: stock", selection.model)).toHaveProperty("error");
    expect(plan("West dispatch", "fast")).toMatchObject({ node: { id: "worker" } });
    expect(plan("West: stock")).toMatchObject({ node: { id: "helper" } });
    expect(plan("Westward", "fast")).toMatchObject({ node: { id: "worker" } });
  });

  it("allows prose titles whose first word happens to match a different-model box", () => {
    const base = runFixture();
    const run = {
      ...base,
      snapshot: {
        ...base.snapshot,
        nodes: base.snapshot.nodes.map((node) =>
          node.kind === "agent" && node.id === "worker"
            ? { ...node, label: "Review", model: { ...selection, model: "fast" } }
            : node.kind === "agent" && node.id === "helper"
              ? { ...node, label: "Implementer" }
              : node,
        ),
        edges: base.snapshot.edges.map((edge) => ({ ...edge, from: WorkflowNodeId.make("lead") })),
      },
    };
    const plan = (title: string, model?: string) =>
      planWorkflowDelegation(
        run,
        run.leadThreadId,
        { title, task: "Check the parser", ...(model ? { target: { model } } : {}) },
        selection,
      );
    // Prose starting with "Review" is a task description, not addressing the Review box.
    expect(plan("Review and test the parser", selection.model)).toMatchObject({
      node: { id: "helper" },
    });
    expect(plan("Review, test, and ship", selection.model)).toMatchObject({
      node: { id: "helper" },
    });
    // Explicitly addressing the Review box with the wrong model is still refused.
    expect(plan("Review", selection.model)).toHaveProperty("error");
    expect(plan("Review: test the parser", selection.model)).toHaveProperty("error");
    expect(plan("Review — test the parser", selection.model)).toHaveProperty("error");
    expect(plan("Review：パーサーを確認", selection.model)).toHaveProperty("error");
  });

  it("does not misread combining marks or non-English prose as a sibling box label", () => {
    const base = runFixture();
    const run = {
      ...base,
      snapshot: {
        ...base.snapshot,
        nodes: base.snapshot.nodes.map((node) =>
          node.kind === "agent" && node.id === "worker"
            ? { ...node, label: "Cafe", model: { ...selection, model: "fast" } }
            : node.kind === "agent" && node.id === "helper"
              ? { ...node, label: "Builder" }
              : node,
        ),
        edges: base.snapshot.edges.map((edge) => ({ ...edge, from: WorkflowNodeId.make("lead") })),
      },
    };
    expect(
      planWorkflowDelegation(
        run,
        run.leadThreadId,
        { title: "Cafe\u0301 menu parser", task: "Parse menu", target: { model: selection.model } },
        selection,
      ),
    ).toMatchObject({ node: { id: "helper" } });
  });

  it("does not invent a workflow level and respects a requested effort without changing drawn options", () => {
    const run = runFixture();
    const input = { task: "Review", title: "Worker", target: { model: selection.model } };
    const implicit = planWorkflowDelegation(run, run.leadThreadId, input, {
      ...selection,
      options: [{ id: "reasoningEffort", value: "low" }],
    });
    if ("error" in implicit) throw new Error(implicit.error);
    expect(implicit.input.target.options).toBeUndefined();
    const speed = { id: "fastMode", value: true };
    const extra = { id: "reasoningEffort", value: "xhigh" };
    const withOptions = {
      ...run,
      snapshot: {
        ...run.snapshot,
        nodes: run.snapshot.nodes.map((node) =>
          node.kind === "agent" && node.id === implicit.node.id
            ? { ...node, model: { ...selection, options: [speed, { ...extra, value: "medium" }] } }
            : node,
        ),
      },
    };
    const explicit = planWorkflowDelegation(
      withOptions,
      run.leadThreadId,
      { ...input, target: { ...input.target, options: [extra, { ...speed, value: false }] } },
      selection,
    );
    if ("error" in explicit) throw new Error(explicit.error);
    expect(explicit.input.target.options).toEqual([speed, extra]);
  });

  it("matches unlabeled boxes that share a model by their run names", () => {
    const base = runFixture();
    const worker = base.snapshot.nodes.find((n) => n.id === "worker")!;
    if (worker.kind !== "agent") throw new Error("fixture");
    const sketch = (id: string, x: number) => ({
      ...worker,
      id: WorkflowNodeId.make(id),
      x,
      label: "",
      text: "gpt 6.1 sol",
    });
    const snapshot = withRunLabels({
      ...base.snapshot,
      nodes: [
        ...base.snapshot.nodes.filter((n) => n.id !== "worker"),
        sketch("left", 0),
        sketch("right", 600),
      ],
      edges: [
        ...base.snapshot.edges.filter((e) => e.to !== "worker"),
        {
          id: WorkflowEdgeId.make("e-left"),
          from: base.snapshot.rootNodeId!,
          to: WorkflowNodeId.make("left"),
          kind: "delegates" as const,
        },
        {
          id: WorkflowEdgeId.make("e-right"),
          from: base.snapshot.rootNodeId!,
          to: WorkflowNodeId.make("right"),
          kind: "delegates" as const,
        },
      ],
    });
    const run = { ...base, snapshot };
    const input = { task: "FizzBuzz", target: { model: selection.model } };
    const ambiguous = planWorkflowDelegation(run, run.leadThreadId, input, selection);
    expect(ambiguous).toMatchObject({
      error: expect.stringContaining("Allowed boxes: gpt 6.1 sol 1 ("),
    });
    expect(
      planWorkflowDelegation(
        run,
        run.leadThreadId,
        { ...input, title: "GPT 6.1 Sol 2: words" },
        selection,
      ),
    ).toMatchObject({ node: { id: "right" } });
    expect(
      planWorkflowDelegation(
        run,
        run.leadThreadId,
        { ...input, title: "gpt 6.1 sol 1: fizz" },
        selection,
      ),
    ).toMatchObject({ node: { id: "left" } });
  });

  it("enforces the drawn model, own children, count, machine and isolation", () => {
    const run = runFixture(),
      input = { task: "Work", target: { model: selection.model }, title: "worker" };
    expect(
      planWorkflowDelegation(
        run,
        run.leadThreadId,
        { ...input, target: { model: "wrong" } },
        selection,
      ),
    ).toMatchObject({ error: expect.stringContaining("Allowed boxes: worker") });
    const accepted = planWorkflowDelegation(run, run.leadThreadId, input, selection);
    expect(accepted).toMatchObject({
      node: { id: "worker" },
      slot: 0,
      input: { target: { model: selection.model, userNamedModel: true } },
    });
    if ("error" in accepted) throw new Error(accepted.error);
    const long = planWorkflowDelegation(
      run,
      run.leadThreadId,
      { ...input, title: `worker ${"x".repeat(500)}` },
      selection,
    );
    if ("error" in long) throw new Error(long.error);
    expect(long.input.title).toHaveLength(200);
    expect(accepted.input.task).toContain("helper brief");
    const full = {
      ...run,
      agents: [
        ...run.agents,
        {
          ...run.agents[0]!,
          nodeId: WorkflowNodeId.make("worker"),
          threadId: ThreadId.make("worker"),
          parentThreadId: run.leadThreadId,
        },
      ],
    };
    expect(planWorkflowDelegation(full, run.leadThreadId, input, selection)).toMatchObject({
      error: expect.stringContaining("count is full"),
    });
    expect(
      planWorkflowDelegation(run, run.leadThreadId, { ...input, isolation: "worktree" }, selection),
    ).toMatchObject({ error: expect.stringContaining("isolation shared") });
  });
  it("disambiguates identical models by label and blocks then successors until every predecessor completes", () => {
    const run = runFixture();
    const snapshot = {
      ...run.snapshot,
      edges: [
        { ...run.snapshot.edges[0]! },
        { ...run.snapshot.edges[1]!, from: WorkflowNodeId.make("lead") },
        {
          id: WorkflowEdgeId.make("then"),
          from: WorkflowNodeId.make("worker"),
          to: WorkflowNodeId.make("helper"),
          kind: "then" as const,
        },
      ],
    };
    const input = { task: "Work", target: { model: selection.model } };
    expect(
      planWorkflowDelegation({ ...run, snapshot }, run.leadThreadId, input, selection),
    ).toHaveProperty("error");
    expect(
      planWorkflowDelegation(
        { ...run, snapshot },
        run.leadThreadId,
        { ...input, title: "helper" },
        selection,
      ),
    ).toMatchObject({ error: expect.stringContaining("Wait for worker") });
    const previous = {
      ...run.agents[0]!,
      nodeId: WorkflowNodeId.make("worker"),
      threadId: ThreadId.make("worker"),
      parentThreadId: run.leadThreadId,
      status: "completed" as const,
    };
    const accepted = planWorkflowDelegation(
      { ...run, snapshot, agents: [...run.agents, previous] },
      run.leadThreadId,
      { ...input, title: "helper" },
      selection,
    );
    expect(accepted).toMatchObject({ node: { id: "helper" }, predecessors: [previous] });
    // A box that did not finish blocks its successor until its own agent goes on.
    const failed = { ...previous, status: "failed" as const };
    for (const title of ["helper", "worker"])
      expect(
        planWorkflowDelegation(
          { ...run, snapshot, agents: [...run.agents, failed] },
          run.leadThreadId,
          { ...input, title },
          selection,
        ),
      ).toMatchObject({
        error: expect.stringContaining(
          "worker did not finish; continue it with t3_thread_send and its taskId.",
        ),
      });
  });
  it("never cuts a preceding result through an emoji", () => {
    for (const lead of ["", "x"]) {
      const threadId = ThreadId.make("one");
      const text = precedingResults(
        [{ threadId, title: "Reviewer" }],
        new Map([[threadId, lead + "🚀".repeat(20_000)]]),
      )!;
      expect(text).toContain("the rest is in thread one");
      expect(text.isWellFormed()).toBe(true);
    }
  });
  it("hands on every preceding result, cutting only the long ones", () => {
    const agents = ["one", "two", "three"].map((id) => ({
      threadId: ThreadId.make(id),
      title: `Reviewer ${id}`,
    }));
    const text = precedingResults(
      agents,
      new Map([
        [agents[0]!.threadId, "x".repeat(40_000)],
        [agents[1]!.threadId, "Short finding."],
      ]),
    )!;
    expect(text.length).toBeLessThan(16_500);
    expect(text).toContain(
      "Reviewer one (first 15986 of 40000 characters; the rest is in thread one):\nxxx",
    );
    expect(text).toContain("Reviewer two:\nShort finding.");
    expect(text).toContain("Reviewer three: read thread three.");
    expect(precedingResults([], new Map())).toBeUndefined();
  });
  it("rolls status up and hides dedicated leads while preserving existing chats", () => {
    const run = runFixture(),
      lead = run.agents[0]!;
    expect(rollupWorkflowRun([{ ...lead, status: "waiting" }], lead.threadId)).toBe("waiting");
    expect(rollupWorkflowRun([{ ...lead, status: "completed" }], lead.threadId)).toBe("completed");
    expect(rollupWorkflowRun([{ ...lead, status: "failed" }], lead.threadId)).toBe("failed");
    expect(rollupWorkflowRun([{ ...lead, status: "interrupted" }], lead.threadId)).toBe(
      "cancelled",
    );
    // The lead stays in the normal list however the run started.
    expect(workflowHiddenThreadIds([run]).has(lead.threadId)).toBe(false);
    expect(workflowHiddenThreadIds([{ ...run, origin: "chat" }]).has(lead.threadId)).toBe(false);
  });
  it("counts the newest attempt and checks predecessor results and successors when replacing a slot", () => {
    const run = runFixture();
    const old = {
      ...run.agents[0]!,
      nodeId: WorkflowNodeId.make("worker"),
      threadId: ThreadId.make("old"),
      parentThreadId: run.leadThreadId,
      status: "failed" as const,
    };
    const retry = {
      ...old,
      threadId: ThreadId.make("retry"),
      retryOf: old.threadId,
      status: "completed" as const,
    };
    const snapshot = {
      ...run.snapshot,
      edges: [
        ...run.snapshot.edges.map((e) =>
          e.to === "helper" ? { ...e, from: WorkflowNodeId.make("lead") } : e,
        ),
        {
          id: WorkflowEdgeId.make("then"),
          kind: "then" as const,
          from: old.nodeId,
          to: WorkflowNodeId.make("helper"),
        },
      ],
    };
    const state = { ...run, snapshot, agents: [...run.agents, old, retry] };
    expect(
      planWorkflowDelegation(
        state,
        run.leadThreadId,
        { task: "Review", title: "helper" },
        selection,
      ),
    ).toMatchObject({ node: { id: "helper" } });
    expect(
      planWorkflowDelegation(
        state,
        run.leadThreadId,
        { task: "Retry", title: "worker" },
        selection,
        [],
        old.nodeId,
        retry.threadId,
      ),
    ).toMatchObject({ slot: 0, node: { id: "worker" } });
    const { retryOf: _retryOf, ...successor } = retry;
    expect(
      planWorkflowDelegation(
        {
          ...state,
          agents: [
            ...state.agents,
            {
              ...successor,
              nodeId: WorkflowNodeId.make("helper"),
              threadId: ThreadId.make("successor"),
            },
          ],
        },
        run.leadThreadId,
        { task: "Retry", title: "worker" },
        selection,
        [],
        old.nodeId,
        retry.threadId,
      ),
    ).toMatchObject({ error: expect.stringContaining("started successor") });
  });
});

it("each same-model sibling can be selected by its displayed workflow label", () => {
  const run = runFixture();
  const legacy = {
    ...run.snapshot,
    nodes: run.snapshot.nodes.map((node) =>
      node.kind === "agent" && node.id !== "lead"
        ? { ...node, label: node.id === "worker" ? "Review" : "review" }
        : node,
    ),
    edges: run.snapshot.edges.map((edge) => ({ ...edge, from: WorkflowNodeId.make("lead") })),
  };
  const snapshot = withRunLabels(legacy);
  const plan = (title: string) =>
    planWorkflowDelegation(
      { ...run, snapshot: legacy },
      run.leadThreadId,
      { task: "Check", target: { model: selection.model }, title },
      selection,
    );
  expect(plan("REVIEW: Check")).toHaveProperty("error");
  expect(plan("review: Check")).toMatchObject({ node: { id: "helper" } });
  for (const node of snapshot.nodes) {
    if (node.kind !== "agent" || node.id === "lead") continue;
    const planned = planWorkflowDelegation(
      { ...run, snapshot },
      run.leadThreadId,
      {
        task: "Check",
        target: { model: selection.model },
        title: node.label.toUpperCase() + ": Check",
      },
      selection,
    );
    expect(planned).toMatchObject({ node: { id: node.id } });
  }
});
