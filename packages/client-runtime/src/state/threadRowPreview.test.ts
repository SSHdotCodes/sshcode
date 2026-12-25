import { ThreadId, RuntimeRequestId } from "@t3tools/contracts";
import { pendingQuestionLine } from "./threadRowPreview.ts";
import { describe, expect, it } from "vite-plus/test";

import { threadRowPreview } from "./threadRowPreview.ts";

describe("threadRowPreview", () => {
  it("shows what a working agent last said", () => {
    expect(
      threadRowPreview({ stepText: "Running tests", replyPreview: "Fixing the failing test." }),
    ).toEqual({ text: "Fixing the failing test.", kind: "note" });
  });

  it("shows the kind of step while the agent has said nothing yet", () => {
    expect(threadRowPreview({ stepText: "Running tests", replyPreview: null })).toEqual({
      text: "Running tests",
      kind: "step",
    });
    // An older server sends no words while the agent works.
    expect(threadRowPreview({ stepText: "Thinking", replyPreview: undefined })).toEqual({
      text: "Thinking",
      kind: "step",
    });
  });

  it("keeps what the chat asks of the user ahead of the agent's words", () => {
    expect(
      threadRowPreview({ stepText: "Approve?", asking: true, replyPreview: "Running the build." }),
    ).toEqual({ text: "Approve?", kind: "step" });
  });

  it("otherwise shows how the latest reply opens", () => {
    expect(threadRowPreview({ stepText: null, replyPreview: "All green." })).toEqual({
      text: "All green.",
      kind: "reply",
    });
  });

  it("shows nothing when there is nothing to say", () => {
    expect(threadRowPreview({ stepText: null, replyPreview: undefined })).toBeNull();
    expect(threadRowPreview({ stepText: " ", replyPreview: null })).toBeNull();
  });
});

describe("pendingQuestionLine", () => {
  const threadId = ThreadId.make("work");
  const requestId = RuntimeRequestId.make("r1");
  const row = {
    kind: "question",
    threadId,
    requestId,
    questions: [
      {
        id: "pick",
        header: "Submission",
        question: "**Choose** a\n [submission](https://example.com)?",
        options: [],
      },
    ],
  };
  it("puts the first decision on a single legible line", () => {
    expect(pendingQuestionLine([row], threadId, requestId)).toBe("Choose a submission?");
  });
  it("names a linked file whose folder has parentheses", () => {
    const questions = [
      { id: "pick", question: "Keep [page.tsx](app/(auth)/page.tsx)?", options: [] },
    ];
    expect(pendingQuestionLine([{ ...row, questions }], threadId, requestId)).toBe(
      "Keep page.tsx?",
    );
  });
  it("cannot leak a stale or unrelated prompt into the list", () => {
    expect(pendingQuestionLine([row], ThreadId.make("other"), requestId)).toBeNull();
    expect(pendingQuestionLine([row], threadId, RuntimeRequestId.make("r2"))).toBeNull();
    expect(pendingQuestionLine([{ ...row, kind: "secret" }], threadId, requestId)).toBeNull();
    expect(pendingQuestionLine([row], threadId, undefined)).toBeNull();
  });
});
