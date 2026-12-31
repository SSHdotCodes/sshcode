import {
  NodeId,
  ProviderInstanceId,
  type OrchestratorMcpDelegateTaskResult,
} from "@t3tools/contracts";
import { makeProviderFailure, providerFailureReport } from "@t3tools/provider-core/server/failure";
import { describe, expect, it } from "vite-plus/test";

import { compactDelegateTaskResult } from "./delegateTaskDetails.ts";

it("pages the original report without repeating a later reply", () => {
  const task = {
    taskId: NodeId.make("draft"),
    status: "completed",
    workState: "result_available",
    providerInstanceId: ProviderInstanceId.make("test"),
    summary: "🧭".repeat(15_360),
    latestTerminalSummary: "Revised.",
  } as const;
  const first = compactDelegateTaskResult(task);
  expect(first.latestTerminalSummary).toBe("Revised.");
  let text = first.summary!;
  let offset = first.nextSummaryOffset;
  expect(offset).toBeDefined();
  while (offset !== undefined) {
    expect(offset).toBe(text.length);
    const page = compactDelegateTaskResult(task, offset);
    expect(page.latestTerminalSummary).toBeUndefined();
    expect(page.summary!.length).toBeGreaterThan(0);
    text += page.summary;
    offset = page.nextSummaryOffset;
  }
  expect(text).toBe(task.summary);
  expect(compactDelegateTaskResult(task, 1).summary).toBe(first.summary);
});

describe("a failed task as an agent reads it", () => {
  const failure = makeProviderFailure({
    class: "provider_error",
    message: "401 login fail: auth info not found (1004)",
    code: "-32603",
  });
  const task: OrchestratorMcpDelegateTaskResult = {
    taskId: NodeId.make("task:1"),
    status: "failed",
    workState: "result_available",
    providerInstanceId: ProviderInstanceId.make("minimax"),
    summary: providerFailureReport(failure),
    failure,
  };

  it("says the reason once", () => {
    const answer = compactDelegateTaskResult(task);
    expect(answer.failure).toEqual({ class: "authentication_error", retryable: false });
    expect(answer.summary).toContain(failure.message);
    expect(JSON.stringify(answer).split("auth info not found")).toHaveLength(2);
  });

  it("keeps the reason where the text beside it leaves it out", () => {
    const report = {
      ...task,
      summary: `${"x".repeat(50)} report`,
      failure: { ...failure, code: "serverOverloaded" },
    };
    expect(compactDelegateTaskResult(report).failure).toEqual({
      ...failure,
      code: "serverOverloaded",
    });
    expect(compactDelegateTaskResult(task, task.summary!.length).failure?.message).toBe(
      failure.message,
    );
    const { summary: _summary, ...unread } = task;
    expect(compactDelegateTaskResult(unread).failure).toEqual(failure);
  });
});
