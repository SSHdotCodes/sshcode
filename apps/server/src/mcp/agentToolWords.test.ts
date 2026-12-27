import { expect, it } from "vite-plus/test";

import { agentToolCatalog } from "./AgentToolCatalog.ts";
import { agentToolsInPlainWords } from "./agentToolWords.ts";

const shown = agentToolsInPlainWords(agentToolCatalog);

it("Settings has words of its own for every tool agents can get", () => {
  const forAgents = new Map(agentToolCatalog.map((tool) => [tool.name, tool.description]));
  expect(shown).toHaveLength(agentToolCatalog.length);
  // A new tool needs a line in agentToolWords.ts: its description is written for agents.
  expect(
    shown.filter((tool) => tool.description === forAgents.get(tool.name)).map(({ name }) => name),
  ).toEqual([]);
});

it("each group is one block, and every line is a short sentence", () => {
  const groups = shown.map(({ group }) => group);
  expect(groups.filter((group, index) => group !== groups[index - 1])).toEqual([
    ...new Set(groups),
  ]);
  expect(
    shown.filter(
      ({ title, description }) =>
        title.length > 36 || description.length > 90 || !description.endsWith("."),
    ),
  ).toEqual([]);
});

it("a tool without words comes last and keeps its own", () => {
  const unknown = { ...agentToolCatalog[0]!, name: "brand_new", title: "Brand new" };
  expect(agentToolsInPlainWords([unknown, ...agentToolCatalog]).at(-1)).toEqual(unknown);
});
