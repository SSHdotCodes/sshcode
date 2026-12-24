import { assert, it } from "@effect/vitest";
import { singleToolOutput } from "./toolOutput.ts";

const answer = { tasks: [{ taskId: "t1", status: "running" }] };
const text = JSON.stringify(answer);

it("keeps an answer sent as text and data once", () => {
  assert.deepEqual(singleToolOutput({ content: text, structuredContent: answer }), answer);
  assert.deepEqual(
    singleToolOutput({ content: [{ type: "text", text }], structuredContent: answer }),
    answer,
  );
});

it("keeps both when they say different things", () => {
  for (const output of [
    { content: "Saved.", structuredContent: answer },
    { content: [{ type: "text", text }, { type: "image" }], structuredContent: answer },
    { content: `${text.slice(0, 12)}…`, structuredContent: answer },
    { content: text },
    { structuredContent: answer },
    text,
    null,
    undefined,
  ])
    assert.strictEqual(singleToolOutput(output), output);
});
