import { describe, expect, it } from "vite-plus/test";
import { ApprovalRequestId, type UserInputAttachmentAnswerPayload } from "@t3tools/contracts";
import {
  getQuestionAnswerPreview,
  getQuestionAnswerText,
  getQuestionTextPreview,
} from "./userInput.ts";

function answer(
  overrides: Partial<UserInputAttachmentAnswerPayload> = {},
): UserInputAttachmentAnswerPayload {
  return {
    requestId: ApprovalRequestId.make("request-1"),
    questionTextById: { scope: "Which repository?" },
    answers: { scope: "Use the private repository" },
    attachmentsByQuestionId: {},
    ...overrides,
  };
}

describe("getQuestionTextPreview", () => {
  it("joins the question texts", () => {
    expect(
      getQuestionTextPreview(
        answer({ questionTextById: { scope: "Which repository?", name: "What name?" } }),
      ),
    ).toBe("Which repository? · What name?");
  });

  it("normalizes whitespace and skips blank texts", () => {
    expect(
      getQuestionTextPreview(
        answer({ questionTextById: { scope: "Which\nrepository?", x: "  " } }),
      ),
    ).toBe("Which repository?");
  });

  it("returns an empty string without question texts", () => {
    expect(getQuestionTextPreview(answer({ questionTextById: undefined }))).toBe("");
  });
});

it("previews a linked answer by name before and after its question card loads", () => {
  const note = "Compare [draft](t3-thread://v1/other) with [setup](docs/(local)/setup.md)";
  const saved = answer({ answers: { scope: ["Files", note] } });
  expect(getQuestionAnswerPreview(saved)).toBe("Files, Compare draft with setup");
  expect(getQuestionAnswerPreview(`What should we check?\nFiles, ${note}`)).toBe(
    "Files, Compare draft with setup",
  );
  expect(getQuestionAnswerText(saved.answers.scope)).toBe(`Files, ${note}`);
});

it("shows a one-line answer without the marks of bold and code", () => {
  const saved = answer({ answers: { scope: "Use **vermilion** for `main`, 2 ** 8 stays" } });
  expect(getQuestionAnswerPreview(saved)).toBe("Use vermilion for main, 2 ** 8 stays");
  expect(getQuestionAnswerPreview("Which one?\nUse **vermilion**")).toBe("Use vermilion");
});
