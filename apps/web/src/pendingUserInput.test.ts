import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { formatInlineContextReference } from "./lib/composerContextReferences";
import { threadContextRecord, threadContextReference } from "./lib/composerContextRecords";

import {
  buildPendingUserInputAnswers,
  initializePendingUserInputDraft,
  pendingUserInputAnswersForSend,
  promptAfterPendingUserInputSubmit,
  promptHoldsSentAnswer,
  carryUnsentAnswersIntoPrompt,
  countAnsweredPendingUserInputQuestions,
  derivePendingUserInputProgress,
  findFirstUnansweredPendingUserInputQuestionIndex,
  projectPendingUserInputAnswer,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "./pendingUserInput";

describe("projectPendingUserInputAnswer", () => {
  const record = threadContextRecord(
    {
      environmentId: EnvironmentId.make("env-answer"),
      threadId: ThreadId.make("reference-thread"),
    },
    "Reference work",
  );

  it("sends thread chips as readable links with the actual thread ID", () => {
    const answer = `Compare ${formatInlineContextReference(threadContextReference(record))}`;
    expect(projectPendingUserInputAnswer(answer, [record])).toBe(
      "Compare [Reference work](t3-thread://v1/reference-thread)",
    );
  });

  it("leaves plain answers unchanged when the draft has unreferenced thread records", () => {
    expect(projectPendingUserInputAnswer("Plain answer", [record])).toBe("Plain answer");
  });

  it("sends a chat link in the words added to a multiple-choice answer", () => {
    const link = formatInlineContextReference(threadContextReference(record));
    const answer = resolvePendingUserInputAnswer(multiSelectQuestion, {
      selectedOptionValues: ["Server", "Web"],
      customAnswer: `Compare ${link}`,
    });
    expect(projectPendingUserInputAnswer(answer, [record], multiSelectQuestion.options)).toEqual([
      "Server",
      "Web",
      "Compare [Reference work](t3-thread://v1/reference-thread)",
    ]);
  });

  it("preserves option values and exact answer text", () => {
    const value = formatInlineContextReference(threadContextReference(record));
    expect(
      projectPendingUserInputAnswer([value], [record], [{ label: "Keep", description: "", value }]),
    ).toEqual([value]);
    const options = [" first\t", "second"];
    expect(projectPendingUserInputAnswer(options, [record])).toBe(options);
    expect(projectPendingUserInputAnswer("  Edited answer\n", [record])).toBe("  Edited answer\n");
  });
});

const singleSelectQuestion = {
  id: "scope",
  header: "Scope",
  question: "What should the plan target first?",
  options: [
    {
      label: "Orchestration-first",
      description: "Focus on orchestration first",
    },
  ],
  multiSelect: false,
} as const;

const multiSelectQuestion = {
  id: "areas",
  header: "Areas",
  question: "Which areas should this change cover?",
  options: [
    {
      label: "Server",
      description: "Server",
    },
    {
      label: "Web",
      description: "Web",
    },
  ],
  multiSelect: true,
} as const;

const nativeChoiceQuestion = {
  id: "result",
  header: "Result",
  question: "Which result should be used?",
  options: [
    { value: " first\t", label: "Result", description: "First result" },
    { value: "second", label: "Result", description: "Second result" },
  ],
  allowCustomAnswer: false,
  multiSelect: false,
} as const;

describe("resolvePendingUserInputAnswer", () => {
  it("lets an optional text question stay blank", () => {
    const textQuestion = { ...singleSelectQuestion, id: "notes", options: [] };
    expect(resolvePendingUserInputAnswer({ ...textQuestion, required: false }, undefined)).toBe("");
    expect(
      resolvePendingUserInputAnswer({ ...textQuestion, required: false }, { customAnswer: " " }),
    ).toBe("");
    expect(resolvePendingUserInputAnswer(textQuestion, { customAnswer: " " })).toBeNull();
    expect(
      resolvePendingUserInputAnswer({ ...textQuestion, required: true }, { customAnswer: "" }),
    ).toBeNull();
  });

  it("preserves exact editor text, including a deliberately cleared answer", () => {
    const question = { ...singleSelectQuestion, initialAnswer: "  Proposed message\n" };
    expect(resolvePendingUserInputAnswer(question, { customAnswer: question.initialAnswer })).toBe(
      question.initialAnswer,
    );
    expect(resolvePendingUserInputAnswer(question, { customAnswer: "  Edited message\n\n" })).toBe(
      "  Edited message\n\n",
    );
    expect(resolvePendingUserInputAnswer(question, { customAnswer: "" })).toBe("");
    expect(resolvePendingUserInputAnswer(question, { customAnswer: " \n" })).toBe(" \n");
    expect(
      setPendingUserInputCustomAnswer(
        { selectedOptionValues: ["Orchestration-first"] },
        "",
        question,
      ),
    ).toEqual({ customAnswer: "" });
    const questions = [question, { ...singleSelectQuestion, id: "follow-up" }];
    const drafts = { scope: { customAnswer: "" } };
    expect(findFirstUnansweredPendingUserInputQuestionIndex(questions, drafts)).toBe(1);
    expect(derivePendingUserInputProgress([question], drafts, 0)).toMatchObject({
      customAnswer: "",
      resolvedAnswer: "",
      canAdvance: true,
      isComplete: true,
    });
  });

  it("prefers a custom answer over selected options", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        selectedOptionValues: ["Orchestration-first"],
        customAnswer: "Keep the existing envelope for one release",
      }),
    ).toBe("Keep the existing envelope for one release");
  });

  it("falls back to the selected option for single-select questions", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        selectedOptionValues: ["Orchestration-first"],
      }),
    ).toBe("Orchestration-first");
  });

  it("returns all selected labels for multi-select questions", () => {
    expect(
      resolvePendingUserInputAnswer(multiSelectQuestion, {
        selectedOptionValues: ["Server", "Web"],
      }),
    ).toEqual(["Server", "Web"]);
  });

  it("sends the selected options and the user's own words together for multi-select questions", () => {
    const typed = setPendingUserInputCustomAnswer(
      { selectedOptionValues: ["Server", "Web"] },
      "and the phone app",
      multiSelectQuestion,
    );
    // Typing keeps the selection, and selecting keeps the typed text.
    expect(typed).toEqual({
      customAnswer: "and the phone app",
      selectedOptionValues: ["Server", "Web"],
    });
    expect(resolvePendingUserInputAnswer(multiSelectQuestion, typed)).toEqual([
      "Server",
      "Web",
      "and the phone app",
    ]);
    const withoutWeb = togglePendingUserInputOptionSelection(multiSelectQuestion, typed, "Web");
    expect(withoutWeb).toEqual({
      customAnswer: "and the phone app",
      selectedOptionValues: ["Server"],
    });
    // With nothing selected the words alone are the answer, as before.
    const wordsOnly = togglePendingUserInputOptionSelection(
      multiSelectQuestion,
      withoutWeb,
      "Server",
    );
    expect(resolvePendingUserInputAnswer(multiSelectQuestion, wordsOnly)).toBe("and the phone app");
    // A single-choice question still takes one or the other.
    expect(
      resolvePendingUserInputAnswer(
        { ...multiSelectQuestion, multiSelect: false },
        { customAnswer: "my own", selectedOptionValues: ["Server"] },
      ),
    ).toBe("my own");
  });

  it("clears the preset selection when a custom answer is entered", () => {
    expect(
      setPendingUserInputCustomAnswer(
        {
          selectedOptionValues: ["Server", "Web"],
        },
        "doesn't matter",
      ),
    ).toEqual({
      customAnswer: "doesn't matter",
    });
  });

  it("does not replace a required choice with a custom answer", () => {
    expect(
      resolvePendingUserInputAnswer(nativeChoiceQuestion, {
        selectedOptionValues: ["second"],
        customAnswer: "Use another result",
      }),
    ).toBe("second");
  });

  it("does not submit labels or unknown values when an option has a value", () => {
    expect(
      resolvePendingUserInputAnswer(nativeChoiceQuestion, {
        selectedOptionValues: ["Result", "unknown"],
      }),
    ).toBeNull();
  });
});

describe("togglePendingUserInputOptionSelection", () => {
  it("toggles options for multi-select questions", () => {
    expect(togglePendingUserInputOptionSelection(multiSelectQuestion, undefined, "Server")).toEqual(
      {
        customAnswer: "",
        selectedOptionValues: ["Server"],
      },
    );

    expect(
      togglePendingUserInputOptionSelection(
        multiSelectQuestion,
        {
          selectedOptionValues: ["Server", "Web"],
        },
        "Server",
      ),
    ).toEqual({
      customAnswer: "",
      selectedOptionValues: ["Web"],
    });
  });

  it("selects and removes options with the same label independently", () => {
    const question = { ...nativeChoiceQuestion, multiSelect: true };
    const firstSelected = togglePendingUserInputOptionSelection(question, undefined, " first\t");
    const bothSelected = togglePendingUserInputOptionSelection(question, firstSelected, "second");

    expect(buildPendingUserInputAnswers([question], { result: bothSelected })).toEqual({
      result: [" first\t", "second"],
    });

    const secondSelected = togglePendingUserInputOptionSelection(
      question,
      bothSelected,
      " first\t",
    );
    expect(buildPendingUserInputAnswers([question], { result: secondSelected })).toEqual({
      result: ["second"],
    });
  });
});

describe("buildPendingUserInputAnswers", () => {
  it("returns a canonical answer map for complete prompts", () => {
    expect(
      buildPendingUserInputAnswers(
        [
          singleSelectQuestion,
          {
            id: "compat",
            header: "Compat",
            question: "How strict should compatibility be?",
            options: [
              {
                label: "Keep current envelope",
                description: "Preserve current wire format",
              },
            ],
            multiSelect: false,
          },
        ],
        {
          scope: {
            selectedOptionValues: ["Orchestration-first"],
          },
          compat: {
            customAnswer: "Keep the current envelope for one release window",
          },
        },
      ),
    ).toEqual({
      scope: "Orchestration-first",
      compat: "Keep the current envelope for one release window",
    });
  });

  it.each([
    ["single-select", singleSelectQuestion, ["Orchestration-first"], '"Orchestration-first"'],
    [
      "multi-select",
      {
        ...multiSelectQuestion,
        options: [
          { label: "Server", description: "Server" },
          { label: "Web", description: "Web" },
        ],
      },
      ["Server", "Web"],
      '["Server","Web"]',
    ],
  ] as const)(
    "sends a %s answer to a question with the id __proto__",
    (_kind, question, selected, json) => {
      const answers = buildPendingUserInputAnswers(
        [
          { ...question, id: "__proto__" },
          { ...singleSelectQuestion, id: "name" },
        ],
        {
          ["__proto__"]: { selectedOptionValues: [...selected] },
          name: { selectedOptionValues: ["Orchestration-first"] },
        },
      );

      expect(JSON.stringify(answers)).toBe(`{"__proto__":${json},"name":"Orchestration-first"}`);
    },
  );

  it("returns arrays for answered multi-select prompts", () => {
    expect(
      buildPendingUserInputAnswers([multiSelectQuestion], {
        areas: {
          selectedOptionValues: ["Server", "Web"],
        },
      }),
    ).toEqual({
      areas: ["Server", "Web"],
    });
  });

  it("returns null when any question is unanswered", () => {
    expect(buildPendingUserInputAnswers([singleSelectQuestion], {})).toBeNull();
  });

  it.each([" first\t", ""])("preserves the exact selected option value %j", (value) => {
    const question = {
      ...nativeChoiceQuestion,
      options: [{ ...nativeChoiceQuestion.options[0], value }, nativeChoiceQuestion.options[1]],
    };
    const draft = togglePendingUserInputOptionSelection(question, undefined, value);

    expect(buildPendingUserInputAnswers([question], { result: draft })).toEqual({ result: value });
    expect(derivePendingUserInputProgress([question], { result: draft }, 0)).toMatchObject({
      selectedOptionValues: [value],
      answeredQuestionCount: 1,
      canAdvance: true,
      isComplete: true,
    });
  });
});

describe("pending user input question progress", () => {
  const questions = [
    singleSelectQuestion,
    {
      id: "compat",
      header: "Compat",
      question: "How strict should compatibility be?",
      options: [
        {
          label: "Keep current envelope",
          description: "Preserve current wire format",
        },
      ],
      multiSelect: false,
    },
  ] as const;

  it("counts only answered questions", () => {
    expect(
      countAnsweredPendingUserInputQuestions(questions, {
        scope: {
          selectedOptionValues: ["Orchestration-first"],
        },
      }),
    ).toBe(1);
  });

  it("finds the first unanswered question", () => {
    expect(
      findFirstUnansweredPendingUserInputQuestionIndex(questions, {
        scope: {
          selectedOptionValues: ["Orchestration-first"],
        },
      }),
    ).toBe(1);
  });

  it("returns the last question index when all answers are complete", () => {
    expect(
      findFirstUnansweredPendingUserInputQuestionIndex(questions, {
        scope: {
          selectedOptionValues: ["Orchestration-first"],
        },
        compat: {
          customAnswer: "Keep it for one release window",
        },
      }),
    ).toBe(1);
  });

  it("derives the active question and advancement state", () => {
    expect(
      derivePendingUserInputProgress(
        questions,
        {
          scope: {
            selectedOptionValues: ["Orchestration-first"],
          },
        },
        0,
      ),
    ).toMatchObject({
      questionIndex: 0,
      activeQuestion: questions[0],
      selectedOptionValues: ["Orchestration-first"],
      customAnswer: "",
      resolvedAnswer: "Orchestration-first",
      answeredQuestionCount: 1,
      isLastQuestion: false,
      isComplete: false,
      canAdvance: true,
    });
  });

  it("treats multi-select questions as answered when they have selected options", () => {
    expect(
      derivePendingUserInputProgress(
        [multiSelectQuestion],
        {
          areas: {
            selectedOptionValues: ["Server", "Web"],
          },
        },
        0,
      ),
    ).toMatchObject({
      selectedOptionValues: ["Server", "Web"],
      resolvedAnswer: ["Server", "Web"],
      canAdvance: true,
      isComplete: true,
    });
  });

  it("requires an option when custom answers are disabled", () => {
    const drafts = { result: { customAnswer: "Use another result" } };

    expect(buildPendingUserInputAnswers([nativeChoiceQuestion], drafts)).toBeNull();
    expect(derivePendingUserInputProgress([nativeChoiceQuestion], drafts, 0)).toMatchObject({
      customAnswer: "",
      usingCustomAnswer: false,
      resolvedAnswer: null,
      answeredQuestionCount: 0,
      canAdvance: false,
      isComplete: false,
    });
  });
});

it("accepts attachment-only answers after every upload finishes", () => {
  const questions = [
    { id: "spec", header: "Spec", question: "Provide a spec", options: [], multiSelect: false },
  ];
  expect(buildPendingUserInputAnswers(questions, { spec: { attachmentCount: 1 } })).toEqual({
    spec: "",
  });
  expect(
    buildPendingUserInputAnswers(questions, {
      spec: { attachmentCount: 1, attachmentsBlocked: true },
    }),
  ).toBeNull();
  expect(
    buildPendingUserInputAnswers([{ ...questions[0]!, allowCustomAnswer: false }], {
      spec: { attachmentCount: 1 },
    }),
  ).toBeNull();
});

describe("composer text across question transitions", () => {
  const questions = [singleSelectQuestion, { ...singleSelectQuestion, id: "second" }];

  it("adopts the exact normal draft into the active question", () => {
    const text = "  Keep typing here\n";
    const drafts = initializePendingUserInputDraft(questions, undefined, 1, text);
    expect(drafts).toEqual({ second: { customAnswer: text } });
    expect(derivePendingUserInputProgress(questions, drafts, 1).customAnswer).toBe(text);
    expect(initializePendingUserInputDraft(questions, drafts, 1, "older draft")).toBe(drafts);
  });

  it("adopts the words, leaving the chat's own attachments out of the answer", () => {
    const chips = "![photo](t3-context://v1/image/image_1) [log](t3-context://v1/file/file_1)";
    const drafts = initializePendingUserInputDraft(
      [singleSelectQuestion],
      undefined,
      0,
      `Use blue ${chips} `,
    );
    expect(buildPendingUserInputAnswers([singleSelectQuestion], drafts)).toEqual({
      scope: "Use blue",
    });
    const justFiles = initializePendingUserInputDraft(
      [singleSelectQuestion],
      undefined,
      0,
      `${chips} `,
    );
    expect(derivePendingUserInputProgress([singleSelectQuestion], justFiles, 0).canAdvance).toBe(
      false,
    );
    expect(justFiles).toEqual({});
  });

  it("keeps the editor format when pretyped text replaces a seeded literal answer", () => {
    const questions = [{ ...singleSelectQuestion, initialAnswer: "Suggested answer" }];
    const drafts = initializePendingUserInputDraft(questions, undefined, 0, "Still typing");
    expect(drafts.scope?.keepComposerEditor).toBe(true);
    expect(
      setPendingUserInputCustomAnswer(drafts.scope, "Still typing more", questions[0])
        .keepComposerEditor,
    ).toBe(true);
  });

  it.each(["button", "Enter"])(
    "submits the live text on the first %s before the answer store catches up",
    () => {
      expect(pendingUserInputAnswersForSend([singleSelectQuestion], {}, 0, "my answer")).toEqual({
        scope: "my answer",
      });
      expect(
        pendingUserInputAnswersForSend(
          [singleSelectQuestion],
          { scope: { customAnswer: "stale" } },
          0,
          "latest keystroke",
        ),
      ).toEqual({ scope: "latest keystroke" });
      expect(pendingUserInputAnswersForSend([singleSelectQuestion], {}, 0, " \n")).toBeNull();
    },
  );

  it("keeps mirrored text on cancellation without appending a second copy", () => {
    const text = "still typing ";
    expect(
      carryUnsentAnswersIntoPrompt(text, questions, { scope: { customAnswer: text } }).prompt,
    ).toBe(text);
  });

  it("restores earlier questions without duplicating the visible answer", () => {
    expect(
      carryUnsentAnswersIntoPrompt("Visible answer", questions, {
        scope: { customAnswer: "Earlier answer" },
        second: { customAnswer: "Visible answer" },
      }),
    ).toEqual({
      prompt: "Visible answer\n\nEarlier answer",
      carriedQuestionIds: ["scope", "second"],
    });
  });

  it("lets an emptied composer submit an option", () => {
    expect(
      pendingUserInputAnswersForSend(
        [singleSelectQuestion],
        { scope: { selectedOptionValues: ["Orchestration-first"], customAnswer: "" } },
        0,
        "",
      ),
    ).toEqual({ scope: "Orchestration-first" });
  });

  it("clears acknowledged text while keeping mention and skill chips in the normal draft", () => {
    expect(promptAfterPendingUserInputSubmit("answer", "answer")).toBe("");
    expect(promptAfterPendingUserInputSubmit("new typing", "answer")).toBe("new typing");
    const text = "Review @AGENTS.md with $review ";
    expect(promptAfterPendingUserInputSubmit(text, text)).toBe("@AGENTS.md $review ");
    // A code comment added while the answer was on its way.
    const chip = "[a.ts L1](t3-context://v1/review-comment/review-comment_1)";
    expect(promptAfterPendingUserInputSubmit(`answer ${chip} `, "answer")).toBe(`${chip} `);
  });

  it("does not send a question's chat mention again with the next message", () => {
    const record = threadContextRecord(
      { environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("other") },
      "Other chat",
    );
    const chip = formatInlineContextReference(threadContextReference(record));
    const answer = `Compare ${chip} `;
    expect(promptAfterPendingUserInputSubmit(answer, answer, [])).toBe("");
    // The same chat may also have been attached to the normal draft.
    expect(promptAfterPendingUserInputSubmit(answer, answer, [record])).toBe(`${chip} `);
    expect(promptAfterPendingUserInputSubmit("Fresh words", answer, [])).toBe("Fresh words");
  });

  it("knows a sent answer in the draft from words that were not sent", () => {
    const chip = "[a.ts L1](t3-context://v1/review-comment/review-comment_1)";
    for (const answers of [{ how: "slowly" }, { how: ["Fast", "slowly"] }]) {
      expect(promptHoldsSentAnswer("slowly ", answers)).toBe(true);
      // A code comment added to the chat while the question was open.
      expect(promptHoldsSentAnswer(`slowly ${chip} `, answers)).toBe(true);
      expect(promptHoldsSentAnswer("slowly but surely", answers)).toBe(false);
      expect(promptHoldsSentAnswer("", answers)).toBe(false);
    }
    expect(promptAfterPendingUserInputSubmit(`slowly ${chip} `, `slowly ${chip} `)).toBe(
      `${chip} `,
    );
  });
});
