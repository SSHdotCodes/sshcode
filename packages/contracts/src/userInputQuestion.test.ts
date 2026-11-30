import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  inferUserInputSelectedOptionLabels,
  normalizeUserInputWhenLabel,
  OrchestrationV2UserInputQuestion,
  shownUserInputQuestions,
  userInputWhenIsValid,
} from "./orchestrationV2.ts";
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
