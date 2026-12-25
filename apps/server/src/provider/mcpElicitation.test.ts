import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { answerMcpElicitation, type McpElicitation } from "./mcpElicitation.ts";

/** Runs one request with the given answer to each card, and keeps what the cards showed. */
const run = (
  request: Omit<McpElicitation, "serverName">,
  ...answers: ReadonlyArray<ProviderUserInputAnswers | null>
) =>
  Effect.gen(function* () {
    const cards: Array<ReadonlyArray<OrchestrationV2UserInputQuestion>> = [];
    const answer = yield* answerMcpElicitation({ serverName: "deploy", ...request }, (questions) =>
      Effect.sync(() => {
        cards.push(questions);
        return answers[cards.length - 1] ?? null;
      }),
    );
    assert.isTrue(cards.flat().every((question) => question.waitsForUser === true));
    return { answer, cards };
  });

const labels = (card: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined) =>
  card?.[0]?.options.map(({ label }) => label);

describe("questions from MCP servers", () => {
  const confirm = {
    message: "Delete the old release?",
    requestedSchema: { type: "object", properties: {} },
  };
  it.effect("asks for a plain yes or no", () =>
    Effect.gen(function* () {
      const yes = yield* run(confirm, { request: "Accept" });
      assert.deepEqual(labels(yes.cards[0]), ["Accept", "Decline"]);
      assert.deepEqual(yes.answer, { action: "accept", content: {} });
      const no = yield* run(confirm, { request: "Decline" });
      assert.deepEqual(no.answer, { action: "decline" });
      assert.deepEqual((yield* run(confirm, null)).answer, { action: "cancel" });
    }),
  );

  it.effect("shows a page to open and never one that is no web page", () =>
    Effect.gen(function* () {
      const url = "https://example.com/connect";
      const done = yield* run({ message: "Sign in", url }, { request: "Done" });
      assert.equal(done.cards[0]?.[0]?.question, `Sign in\n\n${url}`);
      assert.deepEqual(done.answer, { action: "accept" });
      const script = yield* run({ message: "Sign in", url: "javascript:alert(1)" });
      assert.deepEqual(script, { answer: { action: "cancel" }, cards: [] });
    }),
  );

  it.effect("asks for one field on one card, which can also refuse", () =>
    Effect.gen(function* () {
      const field = (property: object) => ({
        message: "How many replicas?",
        requestedSchema: { type: "object", properties: { n: property }, required: ["n"] },
      });
      const count = field({ type: "integer", description: "At least 1" });
      const typed = yield* run(count, { n: "3" });
      assert.equal(typed.cards[0]?.[0]?.question, "How many replicas?\n\nAt least 1");
      assert.deepEqual(typed.answer, { action: "accept", content: { n: 3 } });
      assert.deepEqual((yield* run(count, { n: "Don't answer" })).answer, { action: "decline" });
      // A choice of the server's own called Decline is an answer, not a refusal.
      const choice = field({ type: "string", enum: ["Approve", "Decline"] });
      assert.deepEqual((yield* run(choice, { n: "Decline" })).answer, {
        action: "accept",
        content: { n: "Decline" },
      });
    }),
  );

  it.effect("asks again when an answer does not fit its field", () =>
    Effect.gen(function* () {
      const count = {
        message: "How many replicas?",
        requestedSchema: {
          type: "object",
          properties: { n: { type: "integer" } },
          required: ["n"],
        },
      };
      const { answer, cards } = yield* run(count, { n: "two" }, { n: "2" });
      assert.deepEqual(answer, { action: "accept", content: { n: 2 } });
      assert.lengthOf(cards, 2);
      assert.match(cards[1]![0]!.question, /does not fit.*How many replicas\?/su);
      assert.deepEqual((yield* run(count, { n: "two" }, {})).answer, { action: "cancel" });
    }),
  );

  it.effect("asks first whether to fill in a longer form", () =>
    Effect.gen(function* () {
      const form = {
        message: "Where should this go?",
        requestedSchema: {
          type: "object",
          properties: {
            env: { type: "string", enum: ["staging", "production"] },
            dry: { type: "boolean", title: "Dry run" },
            tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
          },
          required: ["env"],
        },
      };
      const filled = yield* run(
        form,
        { request: "Answer" },
        { env: "staging", dry: "true", tags: ["a"] },
      );
      assert.lengthOf(filled.cards, 2);
      assert.deepEqual(filled.answer, {
        action: "accept",
        content: { env: "staging", dry: true, tags: ["a"] },
      });
      const refused = yield* run(form, { request: "Don't answer" });
      assert.lengthOf(refused.cards, 1);
      assert.deepEqual(refused.answer, { action: "decline" });
    }),
  );
});
