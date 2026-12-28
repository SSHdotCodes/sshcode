import { assert, it } from "@effect/vitest";

import { namedReasoningMode } from "./agentEffort.ts";

const levels = (...ids: ReadonlyArray<string>) => [
  {
    id: "reasoningEffort",
    label: "Reasoning",
    type: "select" as const,
    options: ids.map((id) => ({ id, label: id })),
  },
];
const astra = "gpt-6.3-astra";
const codex = levels("low", "medium", "high", "xhigh", "max", "ultra", "persistent");
const persistent = { id: "reasoningEffort", value: "persistent" };

it("reads a mode the agent wrote beside the model's name", () => {
  for (const words of [
    ["Build Batch 3 local tasks (250+ tasks, Astra Persistent)"],
    [undefined, "User explicitly requested Astra persistent (gpt-6.3-astra) for a large batch"],
    ["Astra (Persistent) builds the next batch"],
    ["Astra 6.3 Persistent"],
    ["Next batch", "The user asked for gpt-6.3-astra persistent"],
    ["Next batch", "Not Opus, the user wants Astra Persistent, no Sonnet either"],
    ["Next batch", "No time limit. Astra Persistent"],
  ])
    assert.deepEqual(namedReasoningMode(astra, codex, words), persistent, String(words));
});

it("leaves the level open when the words name no mode of this model", () => {
  for (const words of [
    [],
    [undefined, undefined],
    ["Fix the persistent cookie store", "The user asked for Astra"],
    ["Persistent storage reviewed by Astra"],
    // The usual levels keep following the user's own: these words often mean something else.
    ["Astra high priority fixes"],
    ["Astra max width bug"],
    ["Opus persistent"],
    ["Port the parser", "The user asked for Astra, not Astra Persistent."],
    ["Port the parser", "Quick fix, so plain Astra rather than gpt-6.3-astra persistent"],
    ["Port the parser", "The user doesn't want Astra Persistent for this"],
    ["Port the parser", "Astra Persistent is not needed here"],
  ])
    assert.isUndefined(namedReasoningMode(astra, codex, words), String(words));
  assert.isUndefined(namedReasoningMode(astra, levels("low", "high"), ["Astra Persistent"]));
  assert.isUndefined(namedReasoningMode(astra, undefined, ["Astra Persistent"]));
});
