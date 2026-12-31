import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  WorkflowId,
  WorkflowRunId,
  type WorkflowStartRequest,
  type WorkflowStartResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  composerWorkflowProblem,
  matchComposerWorkflowItems,
  setComposerWorkflow,
  startPendingWorkflow,
} from "./ComposerWorkflow";
import type { WorkflowResult } from "./useWorkflows";
import { exampleWorkflow } from "./workflowExamples";

describe("matchComposerWorkflowItems", () => {
  const opus = { ...exampleWorkflow("2026-11-06T17:00:00.000Z", false), name: "Opus team" };
  const release = {
    ...exampleWorkflow("2026-11-06T18:00:00.000Z", true),
    id: WorkflowId.make("wf_release"),
  };

  it("offers workflows whose name has every typed word", () => {
    expect(matchComposerWorkflowItems([opus, release], "opus")).toEqual([
      {
        id: `workflow:${opus.id}`,
        type: "workflow",
        workflowId: opus.id,
        updatedAt: opus.updatedAt,
        label: "Opus team",
        description: "Workflow · 5 agents",
      },
    ]);
    expect(
      matchComposerWorkflowItems([opus, release], "the rel").map((item) => item.label),
    ).toEqual(["Ship the release"]);
  });

  it("stays quiet until something is typed", () => {
    expect(matchComposerWorkflowItems([opus, release], "  ")).toEqual([]);
  });
});

describe("sending a message box with a workflow picked", () => {
  const environmentId = EnvironmentId.make("computer");
  const workflowId = WorkflowId.make("wf_release");
  const updatedAt = "2026-12-23T00:00:00.000Z";
  const store = () => useComposerDraftStore.getState();
  const newChat = (name: string, envMode: "local" | "worktree" = "local") => {
    const target = DraftId.make(name);
    store().setProjectDraftThreadId(
      scopeProjectRef(environmentId, ProjectId.make("project")),
      target,
      { threadId: ThreadId.make(`thread-${name}`), envMode },
    );
    store().setPrompt(target, "Ship it");
    setComposerWorkflow(name, { workflowId, name: "Release", updatedAt });
    return { targetKey: name, target, chatThreadId: null };
  };
  const server = () => {
    const requests: WorkflowStartRequest[] = [];
    let answer!: (result: WorkflowResult<WorkflowStartResult>) => void;
    const start = (request: WorkflowStartRequest) => {
      requests.push(request);
      return new Promise<WorkflowResult<WorkflowStartResult>>((resolve) => (answer = resolve));
    };
    const started = {
      ok: true as const,
      value: { runId: WorkflowRunId.make("run"), leadThreadId: ThreadId.make("lead") },
    };
    return {
      requests,
      start,
      answer: () => answer(started),
      fail: (r: WorkflowResult<never>) => answer(r),
    };
  };

  it("starts one team in the chat's project however often Send is pressed", async () => {
    const box = newChat("twice");
    const { requests, start, answer } = server();
    const first = startPendingWorkflow(box, start);
    expect(await startPendingWorkflow(box, start)).toBeNull();
    answer();
    expect((await first)?.result.ok).toBe(true);
    expect(requests).toEqual([
      { workflowId, expectedUpdatedAt: updatedAt, task: "Ship it", projectId: "project" },
    ]);
    expect(store().getComposerDraft(box.target)?.prompt ?? "").toBe("");
    // The workflow is used up: the next message is a normal one.
    expect(await startPendingWorkflow(box, start)).toBeNull();
  });

  it("lets an existing chat lead, and keeps what was typed while the run started", async () => {
    const chat = scopeThreadRef(environmentId, ThreadId.make("chat"));
    store().setPrompt(chat, "Ship it");
    setComposerWorkflow("chat", { workflowId, name: "Release", updatedAt });
    const { requests, start, answer } = server();
    const first = startPendingWorkflow(
      { targetKey: "chat", target: chat, chatThreadId: chat.threadId },
      start,
    );
    store().setPrompt(chat, "Ship it, and then");
    answer();
    await first;
    expect(requests).toEqual([
      { workflowId, expectedUpdatedAt: updatedAt, task: "Ship it", chatThreadId: "chat" },
    ]);
    expect(store().getComposerDraft(chat)?.prompt).toBe("Ship it, and then");
  });

  it("asks for the workflow version picked before typing the task", async () => {
    const box = newChat("picked");
    const selected = "2026-12-24T00:00:00.000Z";
    setComposerWorkflow("picked", { workflowId, name: "Release", updatedAt: selected });
    const { requests, start, answer } = server();
    const sent = startPendingWorkflow(box, start);
    answer();
    await sent;
    expect(requests[0]).toMatchObject({ workflowId, expectedUpdatedAt: selected });
  });

  it("keeps the task and the workflow when the start fails", async () => {
    const box = newChat("fails");
    const { requests, start, fail } = server();
    const first = startPendingWorkflow(box, start);
    fail({ ok: false, message: "Off", issues: [], interrupted: false });
    await first;
    expect(store().getComposerDraft(box.target)?.prompt).toBe("Ship it");
    void startPendingWorkflow(box, start);
    expect(requests).toHaveLength(2);
  });

  it("says what a workflow would leave out", () => {
    const { target } = newChat("problems");
    expect(composerWorkflowProblem(target, "Release")).toBeNull();
    store().setPrompt(target, " ");
    expect(composerWorkflowProblem(target, "Release")).toBe("Describe the task for Release.");
    store().setPrompt(target, "Ship it");
    store().addFiles(target, [
      {
        type: "file",
        id: "file",
        name: "plan.pdf",
        mimeType: "application/pdf",
        sizeBytes: 3,
        file: new File(["abc"], "plan.pdf"),
      },
    ]);
    expect(composerWorkflowProblem(target, "Release")).toBe(
      "A workflow takes text only. Remove attachments and context first.",
    );
    expect(composerWorkflowProblem(newChat("tree", "worktree").target, "Release")).toMatch(
      /worktree/u,
    );
  });
});
