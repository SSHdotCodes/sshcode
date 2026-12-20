import { describe, expect, it } from "vite-plus/test";
import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { carriedModelOptions } from "./threadModelUpdate.ts";

const descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
  {
    id: "effort",
    label: "Reasoning",
    type: "select",
    options: [
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra High" },
    ],
  },
  {
    id: "contextWindow",
    label: "Context",
    type: "select",
    options: [
      { id: "200k", label: "200k" },
      { id: "1m", label: "1M" },
    ],
  },
  { id: "fastMode", label: "Fast", type: "boolean" },
];

describe("an agent's model change", () => {
  it("keeps context and speed the new model offers, never the old level", () => {
    expect(
      carriedModelOptions(
        [
          { id: "effort", value: "xhigh" },
          { id: "contextWindow", value: "1m" },
          { id: "fastMode", value: true },
        ],
        [],
        descriptors,
      ),
    ).toEqual([
      { id: "contextWindow", value: "1m" },
      { id: "fastMode", value: true },
    ]);
  });

  it("drops choices the new model lacks or the agent sets itself", () => {
    expect(
      carriedModelOptions(
        [
          { id: "contextWindow", value: "2m" },
          { id: "fastMode", value: true },
          { id: "thought_level", value: "high" },
          { id: "serviceTier", value: "flex" },
        ],
        [{ id: "fastMode", value: false }],
        descriptors,
      ),
    ).toEqual([]);
  });
});
