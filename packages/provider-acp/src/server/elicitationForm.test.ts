import { assert, describe, it } from "@effect/vitest";

import { parseElicitationForm } from "./elicitationForm.ts";

describe("parseElicitationForm", () => {
  // Kimi Code 2.11.1, packages/acp-server/src/question.ts. The message has
  // the questions, titles may be short headers and descriptions are extra context.
  it("pairs Kimi's questions with their own context and keeps answer keys", () => {
    const options = [
      { const: "Yes", title: "Yes" },
      { const: "No", title: "No" },
    ];
    const schema = {
      type: "object",
      properties: {
        q0: { type: "string", title: "Tests", description: "They take an hour.", oneOf: options },
        q1: {
          type: "array",
          title: "Targets",
          minItems: 1,
          items: {
            anyOf: [
              { const: "a", title: "A" },
              { const: "b", title: "B" },
            ],
          },
        },
      },
      required: ["q0", "q1"],
    };
    const form = parseElicitationForm(schema, "Run all tests?\nWhich targets?", {
      questionsInMessage: true,
    })!;
    assert.deepStrictEqual(
      form.questions.map((q) => [q.header, q.question]),
      [
        ["Tests", "Run all tests?\nThey take an hour."],
        ["Targets", "Which targets?"],
      ],
    );
    assert.deepStrictEqual(form.content({ q0: "No", q1: ["b", "a"] }), {
      q0: "No",
      q1: ["b", "a"],
    });
    const first = "The work is ready.\nRun all tests?";
    const message = `${first}\nWhich targets?`;
    const multiline = parseElicitationForm(schema, message, {
      questionsInMessage: true,
      toolInput: { questions: [{ question: first }, { question: "Which targets?" }] },
    })!;
    assert.deepStrictEqual(
      multiline.questions.map((q) => q.question),
      [`${first}\nThey take an hour.`, "Which targets?"],
    );
    const ambiguous = parseElicitationForm(schema, message, {
      questionsInMessage: true,
      toolInput: { questions: [{ question: "Earlier?" }, { question: "Different?" }] },
    })!;
    assert.deepStrictEqual(
      ambiguous.questions.map((q) => q.question),
      [`${message}\nThey take an hour.`, message],
    );
  });

  it("pairs Kimi 2.12 questions even when every choice has an optional text answer", () => {
    const other = { type: "string", title: "Other" };
    const schema = {
      type: "object",
      properties: {
        q0: {
          type: "string",
          title: "Tests",
          description: "They take an hour.",
          oneOf: [
            { const: "Yes", title: "Yes" },
            { const: "No", title: "No" },
          ],
        },
        q0_other: other,
        q1: {
          type: "array",
          title: "Targets",
          items: {
            anyOf: [
              { const: "Web", title: "Web" },
              { const: "Phone", title: "Phone" },
            ],
          },
        },
        q1_other: other,
      },
    };
    const first = "The build is ready.\nRun all tests?";
    const second = "Which targets?";
    const form = parseElicitationForm(schema, first + "\n" + second, {
      questionsInMessage: true,
      toolInput: { questions: [{ question: first }, { question: second }] },
    })!;
    assert.deepStrictEqual(
      form.questions.map((q) => [q.id, q.header, q.question, q.allowCustomAnswer]),
      [
        ["q0", "Tests", first + "\nThey take an hour.", undefined],
        ["q1", "Targets", second, undefined],
      ],
    );
    assert.deepStrictEqual(form.content({ q0: "Just unit tests", q1: ["Web", "Also desktop"] }), {
      q0_other: "Just unit tests",
      q1: ["Web"],
      q1_other: "Also desktop",
    });
    assert.deepStrictEqual(form.content({ q0: "No", q1: "Desktop" }), {
      q0: "No",
      q1_other: "Desktop",
    });
    assert.deepStrictEqual(form.content({ q0: "Yes", q1: ["Phone", "Web"] }), {
      q0: "Yes",
      q1: ["Phone", "Web"],
    });
  });

  it("lets Vibe 3.2.10 take text alone or with selected options only when it offers Other", () => {
    const multi = {
      type: "array",
      title: "Export",
      description: "Which files?",
      items: { anyOf: [{ const: "JSON", title: "JSON (Recommended)" }] },
    };
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          q0: multi,
          q0_other: { type: "string", title: "Other" },
          q1: { ...multi, title: "Archive", description: "Which to archive?" },
        },
        required: ["q1"],
      },
      "Choose files",
    )!;
    assert.deepStrictEqual(
      form.questions.map((q) => [q.id, q.question, q.allowCustomAnswer]),
      [
        ["q0", "Which files?", undefined],
        ["q1", "Which to archive?", false],
      ],
    );
    assert.deepStrictEqual(form.content({ q0: ["JSON", "CSV"], q1: ["JSON"] }), {
      q0: ["JSON"],
      q0_other: "CSV",
      q1: ["JSON"],
    });
    assert.deepStrictEqual(form.content({ q0: "CSV", q1: ["JSON"] }), {
      q0_other: "CSV",
      q1: ["JSON"],
    });
    assert.isUndefined(form.content({ q0: "CSV", q1: ["CSV"] }));
  });

  it("shows a multiline Kimi question once when its title repeats it", () => {
    const question = "The work is ready.\nRun all tests?";
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: question,
            description: "They take an hour.",
            oneOf: [{ const: "Yes", title: "Yes" }],
          },
        },
        required: ["q0"],
      },
      question,
      { questionsInMessage: true },
    )!;
    assert.deepStrictEqual(
      form.questions.map((q) => [q.header, q.question]),
      [["Question 1", question + "\nThey take an hour."]],
    );
  });

  it("accepts Devin's typed single choice but gives a folded Other field priority", () => {
    const schema = {
      type: "object",
      properties: {
        color: { type: "string", enum: ["red", "blue"] },
        db: { type: "string", enum: ["Postgres", "MySQL"] },
        db__other: { type: "string" },
      },
      required: ["color"],
    };
    const form = parseElicitationForm(schema, "Choose", { allowOther: true })!;
    assert.notStrictEqual(form.questions[0]?.allowCustomAnswer, false);
    assert.deepStrictEqual(form.content({ color: "ochre", db: "SQLite" }), {
      color: "ochre",
      db__other: "SQLite",
    });
    assert.deepStrictEqual(form.content({ color: "red", db: "MySQL" }), {
      color: "red",
      db: "MySQL",
    });
    assert.isUndefined(form.content({ color: "  " }));
    assert.isUndefined(parseElicitationForm(schema, "Choose")!.content({ color: "ochre" }));
  });

  for (const type of ["string", "array"] as const) {
    it.each([
      { values: [" padded ", "", "plain"], labels: ["padded", '""', "plain"] },
      { values: [" a", "a", "b"], labels: ['" a"', '"a"', "b"] },
      { values: [" a", "a", '"a"'], labels: ['" a"', '"a"', '"\\"a\\""'] },
    ])(
      `preserves ${type} enum values with distinct readable labels: $values`,
      ({ values, labels }) => {
        const form = parseElicitationForm(
          {
            type: "object",
            properties: {
              answer:
                type === "array"
                  ? { type, items: { type: "string", enum: values } }
                  : { type, enum: values },
            },
            required: ["answer"],
          },
          "Choose",
        );
        assert(form !== undefined);
        const question = form.questions[0];
        assert(question !== undefined);
        assert.deepStrictEqual(
          question.options.map((option) => option.label),
          labels,
        );
        assert.deepStrictEqual(
          question.options.map((option) => option.value),
          values,
        );
        assert.strictEqual(question.allowCustomAnswer, false);
        assert.strictEqual(question.multiSelect, type === "array" ? true : undefined);
        for (const value of values) {
          const answer = type === "array" ? [value] : value;
          assert.deepStrictEqual(form.content({ answer }), { answer });
        }
      },
    );
  }

  it("asks each question once when a choice has a free-text companion field", () => {
    // OMP's ask dialog follows each choice `q<n>` with a free-text `q<n>__other` field.
    const ask = (question: string, header: string) => ({
      type: "string",
      title: question,
      description: header,
      oneOf: [
        { const: "Yes", title: "Yes" },
        { const: "No", title: "No" },
      ],
    });
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          q0: ask("Use Postgres for the new service?", "Database"),
          q0__other: { type: "string", title: "Other (type your own)" },
          q1: ask("Deploy to staging first?", "Deploy"),
          q1__other: { type: "string", title: "Other (type your own)" },
        },
      },
      "Answer 2 questions",
    );
    assert(form !== undefined);
    assert.deepStrictEqual(
      form.questions.map((question) =>
        [question.header, question.question].some((text) => text.endsWith("?")),
      ),
      [true, true],
    );
    assert.deepStrictEqual(form.content({ q0: "Yes", q1: "Only on Fridays" }), {
      q0: "Yes",
      q1__other: "Only on Fridays",
    });

    // A single-underscore `<id>_other` companion folds the same way.
    const singleUnderscore = parseElicitationForm(
      {
        type: "object",
        properties: {
          q0: ask("Use Postgres for the new service?", "Database"),
          q0_other: { type: "string", title: "Other" },
        },
      },
      "Answer 1 question",
    );
    assert(singleUnderscore !== undefined);
    assert.deepStrictEqual(
      singleUnderscore.questions.map((question) => question.id),
      ["q0"],
    );
    assert.deepStrictEqual(singleUnderscore.content({ q0: "Only on Fridays" }), {
      q0_other: "Only on Fridays",
    });

    // A multi-select answer can carry options and free text together, so both fields stay.
    const multi = parseElicitationForm(
      {
        type: "object",
        properties: {
          q0: { type: "array", title: "Databases?", items: { anyOf: [{ const: "Postgres" }] } },
          q0__other: { type: "string", title: "Other (type your own)" },
        },
      },
      "Databases?",
    );
    assert(multi !== undefined);
    assert.deepStrictEqual(
      multi.questions.map((question) => [question.id, question.required]),
      [
        ["q0", undefined],
        ["q0__other", false],
      ],
    );
    assert.deepStrictEqual(multi.content({ q0: ["Postgres"], q0__other: "SQLite" }), {
      q0: ["Postgres"],
      q0__other: "SQLite",
    });
  });

  it("marks optional number and integer fields as not required and omits blank answers", () => {
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          limit: { type: "integer" },
          ratio: { type: "number" },
          retries: { type: "integer" },
          threshold: { type: "number" },
        },
        required: ["retries", "threshold"],
      },
      "Configure limits",
    );
    assert(form !== undefined);
    assert.deepStrictEqual(
      form.questions.map((question) => [question.id, question.required]),
      [
        ["limit", false],
        ["ratio", false],
        ["retries", undefined],
        ["threshold", undefined],
      ],
    );
    assert.deepStrictEqual(form.content({ limit: "", ratio: "", retries: "3", threshold: "0.5" }), {
      retries: 3,
      threshold: 0.5,
    });
    assert.isUndefined(form.content({ limit: "", ratio: "", retries: "", threshold: "0.5" }));
  });

  it("never takes silence for a yes: a yes or no field waits for the user", () => {
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          remove: { type: "boolean", title: "Delete the old database?" },
          size: { type: "string", enum: ["small", "large"] },
        },
      },
      "Confirm",
    )!;
    assert.deepStrictEqual(
      form.questions.map((question) => question.waitsForUser),
      [true, undefined],
    );
  });

  const pick = (properties: Record<string, unknown>) => ({
    q0: {
      type: "string",
      title: "Color",
      description: "Which color?",
      oneOf: [
        { const: "Red", title: "Red" },
        { const: "Blue", title: "Blue" },
      ],
      ...properties,
    },
  });
  const ask = (
    properties: Record<string, unknown>,
    options?: Parameters<typeof parseElicitationForm>[2],
  ) => {
    const question = parseElicitationForm(
      { type: "object", properties: pick(properties) },
      "Please answer",
      options,
    )!.questions[0]!;
    return [question.header, question.question, ...question.options.map((o) => o.description)];
  };

  it("moves the option lines Qwen Code writes under a question to the options", () => {
    assert.deepStrictEqual(
      ask({ description: "Which color?\nIt stays.\nRed: like a rose\nor two\nBlue" }),
      ["Color", "Which color?\nIt stays.", "like a rose\nor two", "Blue"],
    );
    for (const description of [
      "Which color?\nRed: like a rose",
      "Which color?\nBlue: sea\nRed: rose",
      "Which color?\nRed roses\nBlue: sea",
      "Red: rose\nBlue: sea",
    ])
      assert.deepStrictEqual(ask({ description }), ["Color", description, "Red", "Blue"]);
  });

  it("describes the options from the call that asks, as Mistral Vibe leaves that out", () => {
    const options = [{ label: "Red", description: "like a rose" }, { label: "Blue" }];
    const toolInput = {
      questions: [
        { question: "Another?", options: [] },
        { question: "Which color?", options },
      ],
    };
    assert.deepStrictEqual(ask({}, { toolInput }), [
      "Color",
      "Which color?",
      "like a rose",
      "Blue",
    ]);
    assert.deepStrictEqual(
      ask({}, { toolInput: { questions: [{ question: "Another?", options }] } }),
      ["Color", "Which color?", "Red", "Blue"],
    );
  });

  it("asks a title that is the question, with its description under it", () => {
    const title = "Which color for the door?";
    const asTitle = { fieldTitleIsQuestion: true };
    assert.deepStrictEqual(
      ask({ title, description: "The house is white." }, asTitle).slice(0, 2),
      ["Question 1", `${title}\nThe house is white.`],
    );
    assert.deepStrictEqual(ask({ title, description: undefined }, asTitle).slice(0, 2), [
      "Question 1",
      title,
    ]);
  });
});
