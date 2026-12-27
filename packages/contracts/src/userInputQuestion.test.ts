import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  inferUserInputSelectedOptionLabels,
  normalizeUserInputWhenLabel,
  OrchestrationV2UserInputQuestion,
  pickedUserInputImages,
  shownUserInputQuestions,
  userInputQuestionsForAgent,
  userInputWhenIsValid,
} from "./orchestrationV2.ts";
import { OrchestratorMcpAskUserInput } from "./orchestratorMcp.ts";
import { UserInputAttachmentAnswerPayload } from "./providerPolicy.ts";
import { UserInputQuestion } from "./providerRuntime.ts";

const question = { id: "editor", header: "Message", question: "Edit message", options: [] };

describe("initial user input answers", () => {
  it("keeps existing question payloads compatible and preserves exact initial text", () => {
    for (const schema of [UserInputQuestion, OrchestrationV2UserInputQuestion]) {
      const decode = Schema.decodeUnknownSync(schema);
      expect(decode(question).initialAnswer).toBeUndefined();
      for (const initialAnswer of [
        "",
        "  fix(server): keep whitespace\n\n",
        "detail\n".repeat(500),
      ]) {
        expect(decode({ ...question, initialAnswer }).initialAnswer).toBe(initialAnswer);
      }
    }
  });
});

describe("conditional user input questions", () => {
  const option = (label: string) => ({ label, description: label });
  const card = [
    {
      id: "q1",
      header: "One",
      question: "One?",
      options: [option("Yes (Recommended)"), option("No")],
    },
    { id: "q2", header: "Two", question: "Two?", options: [option("Detail")], when: "Yes" },
    { id: "q3", header: "Three", question: "Three?", options: [option("More")], when: "Detail" },
    { id: "q4", header: "Four", question: "Four?", options: [option("Later")], when: "Missing" },
  ];

  it("normalizes labels by trimming and removing a trailing recommendation suffix without collapsing a literal badge", () => {
    expect(normalizeUserInputWhenLabel("  Yes (Recommended)  ")).toBe("Yes");
    expect(normalizeUserInputWhenLabel("Yes (recommended)")).toBe("Yes");
    expect(normalizeUserInputWhenLabel("(Recommended)")).toBe("(Recommended)");
    expect(normalizeUserInputWhenLabel("  (Recommended)  ")).toBe("(Recommended)");
    expect(normalizeUserInputWhenLabel("   ")).toBe("");
  });

  it("accepts only a non-blank condition naming an earlier option label", () => {
    expect(userInputWhenIsValid(card, 0)).toBe(true);
    expect(userInputWhenIsValid(card, 1)).toBe(true);
    expect(userInputWhenIsValid(card, 2)).toBe(true);
    expect(userInputWhenIsValid(card, 3)).toBe(false);
    expect(userInputWhenIsValid([{ ...card[0]!, when: "Yes" }], 0)).toBe(false);
    expect(userInputWhenIsValid([card[0]!, { ...card[1]!, when: "" }], 1)).toBe(false);
    expect(userInputWhenIsValid([card[0]!, { ...card[1]!, when: "   " }], 1)).toBe(false);
    expect(userInputWhenIsValid([card[0]!, { ...card[1]!, when: "Detail" }], 1)).toBe(false);

    const literalRecommended = [
      { id: "q1", header: "One", question: "One?", options: [option("(Recommended)")] },
      { id: "q2", header: "Two", question: "Two?", options: [], when: "(Recommended)" },
      { id: "q3", header: "Three", question: "Three?", options: [], when: "   " },
    ];
    expect(userInputWhenIsValid(literalRecommended, 1)).toBe(true);
    expect(userInputWhenIsValid(literalRecommended, 2)).toBe(false);
  });

  it("ignores the recommended suffix and follows a chain of conditions", () => {
    expect(shownUserInputQuestions(card, {}).map((q) => q.id)).toEqual(["q1"]);
    expect(shownUserInputQuestions(card, { q1: ["Yes (Recommended)"] }).map((q) => q.id)).toEqual([
      "q1",
      "q2",
    ]);
    expect(
      shownUserInputQuestions(card, { q1: ["Yes (Recommended)"], q2: ["Detail"] }).map((q) => q.id),
    ).toEqual(["q1", "q2", "q3"]);
  });

  it("treats any selected option of a multi-select answer as a trigger", () => {
    expect(
      shownUserInputQuestions(card, { q1: ["No", "Yes (Recommended)"] }).map((q) => q.id),
    ).toEqual(["q1", "q2"]);
  });

  it("infers picked options from answers without treating blank or unmatched text as picks", () => {
    expect(inferUserInputSelectedOptionLabels(card[0]!, "Yes")).toEqual(["Yes (Recommended)"]);
    expect(inferUserInputSelectedOptionLabels(card[0]!, "Yes (Recommended)")).toEqual([
      "Yes (Recommended)",
    ]);
    expect(inferUserInputSelectedOptionLabels(card[0]!, "Maybe tomorrow")).toEqual([]);
    expect(inferUserInputSelectedOptionLabels(card[0]!, ["No", "Yes", "Extra note"])).toEqual([
      "No",
      "Yes (Recommended)",
    ]);

    const literal = { options: [option("(Recommended)")] };
    expect(inferUserInputSelectedOptionLabels(literal, "")).toEqual([]);
    expect(inferUserInputSelectedOptionLabels(literal, "   ")).toEqual([]);
    expect(inferUserInputSelectedOptionLabels(literal, "(Recommended)")).toEqual(["(Recommended)"]);
  });
});

const decodeAnswerPayload = Schema.decodeUnknownSync(UserInputAttachmentAnswerPayload);
const encodeAnswerPayload = Schema.encodeSync(UserInputAttachmentAnswerPayload);
const decodeAskUserInput = Schema.decodeUnknownSync(OrchestratorMcpAskUserInput);

it("keeps the draft IDs of question uploads alongside their new server IDs", () => {
  const attachments = [
    {
      type: "file",
      id: "saved-a",
      draftAttachmentId: "local-a",
      name: "review.txt",
      mimeType: "text/plain",
      sizeBytes: 9,
    },
    {
      type: "image",
      id: "saved-b",
      draftAttachmentId: "local-b",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 12,
    },
  ];
  const answer = decodeAnswerPayload({
    requestId: "question",
    answers: { scope: "Check both" },
    attachmentsByQuestionId: { scope: attachments },
  });
  expect(encodeAnswerPayload(answer).attachmentsByQuestionId.scope).toEqual(attachments);
});

describe("question pictures", () => {
  const image = (name: string) => ({
    attachmentId: `thread-${name.replace(".", "-")}`,
    name,
    mimeType: "image/png",
    width: 1200,
    height: 750,
  });
  const card = {
    id: "q1",
    header: "Design",
    question: "Which looks better?",
    image: image("current.png"),
    options: [
      { label: "A (Recommended)", description: "Dense", image: image("a.png") },
      { label: "B", description: "Airy", image: image("b.png") },
      { label: "Neither", description: "Neither" },
    ],
  };

  it("decodes pictures on a question and its options, and cards saved before them", () => {
    for (const schema of [UserInputQuestion, OrchestrationV2UserInputQuestion]) {
      const decode = Schema.decodeUnknownSync(schema);
      const decoded = decode(card);
      expect(decoded.image).toEqual(image("current.png"));
      expect(decoded.options.map((option) => option.image?.name)).toEqual([
        "a.png",
        "b.png",
        undefined,
      ]);
      const { image: _image, ...old } = card;
      const legacy = decode({ ...old, options: [{ label: "A", description: "Dense" }] });
      expect(legacy.image).toBeUndefined();
      expect(legacy.options[0]?.image).toBeUndefined();
      expect(() =>
        decode({ ...card, image: { ...image("x.txt"), mimeType: "text/plain" } }),
      ).toThrow();
    }
  });

  it("takes a path per picture in ask_user input", () => {
    const input = decodeAskUserInput({
      questions: [
        {
          question: "Which looks better?",
          image: "/tmp/current.png",
          options: [{ label: "A", image: "/tmp/a.png" }, { label: "B" }],
        },
      ],
    });
    expect(input.questions[0]?.image).toBe("/tmp/current.png");
    expect(input.questions[0]?.options?.map((option) => option.image)).toEqual([
      "/tmp/a.png",
      undefined,
    ]);
  });

  it("keeps the pictures of picked options for the answer's history", () => {
    expect(pickedUserInputImages([card], { q1: "B" })).toEqual({ q1: [image("b.png")] });
    expect(pickedUserInputImages([card], { q1: ["A", "B"] })).toEqual({
      q1: [image("a.png"), image("b.png")],
    });
    expect(pickedUserInputImages([card], { q1: "Neither" })).toBeUndefined();
    expect(pickedUserInputImages([card], { q1: "Something else" })).toBeUndefined();
    const answer = { requestId: "r", answers: { q1: "B" }, attachmentsByQuestionId: {} };
    expect(decodeAnswerPayload(answer).pickedImagesByQuestionId).toBeUndefined();
    expect(
      decodeAnswerPayload({ ...answer, pickedImagesByQuestionId: { q1: [image("b.png")] } })
        .pickedImagesByQuestionId,
    ).toEqual({ q1: [image("b.png")] });
  });

  it("shows agents each picture as its file name", () => {
    expect(userInputQuestionsForAgent([card])).toEqual([
      {
        ...card,
        image: "current.png",
        options: [
          { label: "A (Recommended)", description: "Dense", image: "a.png" },
          { label: "B", description: "Airy", image: "b.png" },
          { label: "Neither", description: "Neither" },
        ],
      },
    ]);
  });
});
