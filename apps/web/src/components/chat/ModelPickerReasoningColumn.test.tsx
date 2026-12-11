import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { isReasoningSelectDescriptor } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  describeReasoningLevel,
  getTraitsSectionVisibility,
  hasTraitsBesidesReasoning,
} from "./TraitsPicker";

const CODEX = ProviderDriverKind.make("codex");
const INSTANCE = ProviderInstanceId.make("codex");

const EFFORT: ProviderOptionDescriptor = {
  id: "reasoningEffort",
  label: "Reasoning",
  type: "select",
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
  ],
  currentValue: "high",
};
const FAST: ProviderOptionDescriptor = {
  id: "fastMode",
  label: "Fast Mode",
  type: "boolean",
  currentValue: false,
};

function model(descriptors: ReadonlyArray<ProviderOptionDescriptor>): ServerProviderModel {
  return {
    slug: "gpt-6.1-sol",
    name: "GPT-6.1-Sol",
    capabilities: { optionDescriptors: [...descriptors] },
  } as unknown as ServerProviderModel;
}

function visibility(descriptors: ReadonlyArray<ProviderOptionDescriptor>) {
  return getTraitsSectionVisibility({
    provider: CODEX,
    models: [model(descriptors)],
    model: "gpt-6.1-sol",
    prompt: "",
    modelOptions: [],
    planModeEnabled: false,
  });
}

describe("Reasoning column", () => {
  it("recognizes effort ids and an agent's own reasoning control", () => {
    expect(isReasoningSelectDescriptor(EFFORT)).toBe(true);
    expect(
      isReasoningSelectDescriptor({
        id: "thought_level",
        label: "Thought level",
        type: "select",
        options: [{ id: "deep", label: "Deep" }],
        role: "reasoning",
      }),
    ).toBe(true);
    expect(isReasoningSelectDescriptor(FAST)).toBe(false);
  });

  it("leaves the traits control only when something besides effort remains", () => {
    expect(hasTraitsBesidesReasoning(visibility([EFFORT]))).toBe(false);
    expect(hasTraitsBesidesReasoning(visibility([EFFORT, FAST]))).toBe(true);
  });

  it("names the model's effort for the picker trigger", () => {
    expect(
      describeReasoningLevel({
        provider: CODEX,
        instanceId: INSTANCE,
        models: [model([EFFORT])],
        model: "gpt-6.1-sol",
        prompt: "",
        modelOptions: [],
        planModeEnabled: false,
      }),
    ).toEqual({ label: "High", barCount: 3, filledBars: 3, fx: 1, accent: undefined });
    expect(
      describeReasoningLevel({
        provider: CODEX,
        instanceId: INSTANCE,
        models: [model([FAST])],
        model: "gpt-6.1-sol",
        prompt: "",
        modelOptions: [],
        planModeEnabled: false,
      }),
    ).toBeNull();
  });
});
