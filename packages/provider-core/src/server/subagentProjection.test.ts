import { describe, expect, it } from "vite-plus/test";

import { makeProviderFailure } from "./failure.ts";
import {
  subagentResultForRun,
  subagentThreadTitle,
  threadWithoutOwnState,
} from "./subagentProjection.ts";

it("tells the lead of a failed subagent what to do about it", () => {
  const failure = makeProviderFailure({
    class: "provider_error",
    message: "401 login fail: auth info not found (1004)",
  });
  type Input = Parameters<typeof subagentResultForRun>;
  const error = { id: "item:1", runId: "run:1", type: "error", ordinal: 1, failure };
  const result = subagentResultForRun(
    { messages: [], turnItems: [error] } as unknown as Input[0],
    { id: "run:1", status: "failed" } as unknown as Input[1],
  );
  expect(result.text).toBe(
    "401 login fail: auth info not found (1004)\nSigned out. Sign in again. Until then this model fails here, follow-ups too: switch the subagent's model or use another provider.",
  );
});

describe("subagentThreadTitle", () => {
  it("leaves a secret of the task out, also when the title is cut inside it", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    expect(subagentThreadTitle({ parentTitle: "Lead", prompt: `Push with ${token} to main` })).toBe(
      "Push with [REDACTED] to main",
    );
    const cut = subagentThreadTitle({
      parentTitle: "Lead",
      prompt: `${"Look at the server. ".repeat(3)}${token}`,
    });
    expect(cut).not.toContain("ghp_");
  });

  it("keeps an ordinary task and names an empty one after its lead", () => {
    expect(
      subagentThreadTitle({ parentTitle: "Lead", prompt: "Fix the token refresh: port 8080" }),
    ).toBe("Fix the token refresh: port 8080");
    expect(subagentThreadTitle({ parentTitle: "Lead", prompt: " ", ordinal: 2 })).toBe(
      "Lead subagent 2",
    );
  });
});

it("sends the final completed proposal even when a prior one was loaded last", () => {
  type Input = Parameters<typeof subagentResultForRun>;
  const proposal = (ordinal: number, markdown: string) => ({
    id: `plan-${ordinal}`,
    runId: "run-1",
    type: "proposed_plan",
    parentItemId: null,
    status: "completed",
    streaming: false,
    ordinal,
    markdown,
  });
  const result = subagentResultForRun(
    {
      messages: [],
      turnItems: [
        proposal(3, "Final"),
        { ...proposal(4, "Draft"), streaming: true },
        proposal(2, "Earlier"),
      ],
    } as unknown as Input[0],
    { id: "run-1", status: "completed" } as unknown as Input[1],
  );
  expect(result).toMatchObject({ text: "Final", turnItemId: "plan-3" });
});

it("leaves a failed title try with the chat it was made for", () => {
  const failed = { title: "Lead", titleRegenerationFailure: { requestId: "1", message: "No" } };
  expect(threadWithoutOwnState(failed as never)).toEqual({ title: "Lead" });
});
