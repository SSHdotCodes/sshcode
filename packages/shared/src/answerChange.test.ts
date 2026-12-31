import {
  OrchestrationMessageContext,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { answerChangeMessage, questionChoice, readAnswerChange } from "./answerChange.ts";

const decodeContext = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationMessageContext));

const install: OrchestrationV2UserInputQuestion = {
  id: "install",
  header: "Installs",
  question: "How should I install during this round?\nEach install restarts the app.",
  options: [
    { label: "One build in the morning (Recommended)", description: "Restarts once." },
    { label: "Ask before each build", description: "You decide every time.", value: "ask" },
  ],
};
const parts: OrchestrationV2UserInputQuestion = {
  id: "parts",
  header: "Parts",
  question: "Which parts?",
  multiSelect: true,
  options: [
    { label: "Mac", description: "The app." },
    { label: "Phone", description: "The app on the phone." },
  ],
};

describe("changing an answer", () => {
  it("says which question, what is new and what it replaces", () => {
    const change = answerChangeMessage({
      requestId: "request-1",
      questions: [install, parts],
      answers: { install: "One build in the morning (Recommended)", parts: ["Mac"] },
      choices: { install: { options: ["ask"], words: "" } },
    });

    expect(change?.text).toBe(
      [
        "I changed my answer.",
        "",
        "How should I install during this round?",
        "New answer: Ask before each build",
        "Before: One build in the morning (Recommended)",
      ].join("\n"),
    );
  });

  it("is read back after a trip over the wire, with the answers that stayed", () => {
    const change = answerChangeMessage({
      requestId: "request-1",
      questions: [install, parts],
      answers: { install: "One build in the morning (Recommended)", parts: ["Mac"] },
      choices: {
        install: { options: [], words: "Only at night" },
        parts: { options: ["Mac"], words: "" },
      },
    })!;
    const context = decodeContext(JSON.stringify(change.context));

    expect(readAnswerChange({ text: change.text, context })).toEqual({
      requestId: "request-1",
      questionTextById: { install: install.question, parts: parts.question },
      answers: { install: "Only at night", parts: ["Mac"] },
      attachmentsByQuestionId: {},
    });
    // Reworded while it waited in the queue: the person's own words count.
    expect(readAnswerChange({ text: "Never mind", context })).toBeNull();
    expect(readAnswerChange({ text: change.text })).toBeNull();
  });

  it("sends nothing while the answer is the same or missing", () => {
    const input = {
      requestId: "request-1",
      questions: [install],
      answers: { install: "ask" },
    };
    expect(
      answerChangeMessage({ ...input, choices: { install: { options: ["ask"], words: " " } } }),
    ).toBeNull();
    expect(
      answerChangeMessage({ ...input, choices: { install: { options: [], words: "" } } }),
    ).toBeNull();
  });

  it("adds own words to a multiple choice, in the card's order", () => {
    const change = answerChangeMessage({
      requestId: "request-1",
      questions: [parts],
      answers: { parts: { answers: ["Phone"] } },
      choices: { parts: { options: ["Phone", "Mac"], words: "and the site" } },
    });

    expect(change?.text).toContain("New answer: Mac, Phone, and the site\nBefore: Phone");
    expect(readAnswerChange(change!)?.answers).toEqual({ parts: ["Mac", "Phone", "and the site"] });
  });

  it("finds the picked options by value or label, and keeps other words apart", () => {
    expect(questionChoice(install, "ask")).toEqual({ options: ["ask"], words: "" });
    expect(questionChoice(install, "Ask before each build")).toEqual({
      options: ["ask"],
      words: "",
    });
    expect(questionChoice(parts, ["Mac", "the site"])).toEqual({
      options: ["Mac"],
      words: "the site",
    });
    expect(questionChoice(parts, undefined)).toEqual({ options: [], words: "" });
  });
});
