import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import {
  effortPicked,
  draftPickerChoice,
  rememberedOptionsForModel,
  defaultModelOptions,
  harnessDefaultsControls,
  harnessDefaultsSummary,
  patchHarnessDefaults,
  withDefaultSelectOptions,
} from "./harnessDefaults.ts";

const id = ProviderInstanceId.make("codex");
const provider = {
  instanceId: id,
  nativeModelDefaults: { model: "native", options: { reasoningEffort: "high" } },
  models: [
    {
      slug: "native",
      name: "Native model",
      isDefault: true,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Effort",
            type: "select",
            currentValue: "xhigh",
            nativeValue: "high",
            options: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra high", isDefault: true },
            ],
          },
        ],
      },
    },
  ],
} as unknown as ServerProvider;

describe("shared Mac and iPhone defaults controls", () => {
  it("keeps speed but defers stale device effort and records only explicit thinking choices", () => {
    const thinking = {
      type: "select",
      role: "reasoning",
      id: "thought_level",
      label: "Thinking",
      effortSource: "personal",
      currentValue: "high",
      options: [
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra" },
      ],
    } as const;
    const speed = { id: "fast", value: true };
    const stale = { id: "thought_level", value: "xhigh" };
    expect(rememberedOptionsForModel([thinking], [speed, stale])).toEqual([speed]);
    const model = {
      slug: "neon",
      name: "Neon",
      isCustom: false,
      capabilities: { optionDescriptors: [thinking] },
    };
    expect(defaultModelOptions(model, ProviderDriverKind.make("antigravity"), [stale])).toEqual([]);
    expect(defaultModelOptions(model)).toEqual([{ id: "thought_level", value: "high" }]);
    expect(rememberedOptionsForModel([], [speed, stale])).toEqual([speed, stale]);
    expect(effortPicked([thinking], speed, 1)).toBeUndefined();
    expect(effortPicked([thinking], { ...stale, value: "unknown" }, 2)).toBeUndefined();
    expect(effortPicked([thinking], { ...stale, value: "" }, 3)).toEqual({
      id: stale.id,
      value: null,
      pickedAt: 3,
    });
    const pick = { model: "neon", modelPickedAt: 4, effort: effortPicked([thinking], stale, 5)! };
    expect(draftPickerChoice(pick, { model: "neon", modelPickedAt: 6 })).toEqual({
      ...pick,
      modelPickedAt: 6,
    });
    expect(draftPickerChoice(pick, { model: "other", modelPickedAt: 7 })).toEqual({
      model: "other",
      modelPickedAt: 7,
    });
  });
  it("retains independent model and option edits and resets only the requested choice", () => {
    const state = {
      harnesses: {
        [id]: { model: "native", options: { reasoningEffort: "xhigh", serviceTier: "fast" } },
      },
    };
    expect(
      patchHarnessDefaults(state, { harnesses: { [id]: { options: { reasoningEffort: null } } } }),
    ).toEqual({ harnesses: { [id]: { model: "native", options: { serviceTier: "fast" } } } });
    expect(
      patchHarnessDefaults(state, { harnesses: { [id]: { model: null } } }).harnesses[id]?.options,
    ).toEqual(state.harnesses[id]?.options);
    expect(patchHarnessDefaults(state, { harnesses: { [id]: null } })).toEqual({ harnesses: {} });
  });
  it("sums a harness up in one line for its folded row", () => {
    const summary = (harnesses: Record<string, unknown>) =>
      harnessDefaultsSummary(harnessDefaultsControls(provider, { harnesses } as never));
    expect(summary({})).toBe("Last used");
    expect(summary({ [id]: { options: { reasoningEffort: "xhigh" } } })).toBe("Extra high");
    expect(summary({ [id]: { model: "native", options: { reasoningEffort: "high" } } })).toBe(
      "Native model · High",
    );
    expect(summary({ [id]: { model: "retired" } })).toBe("retired");
  });
  it("shows the resolved native model and native effort separately from the app's choices", () => {
    const controls = harnessDefaultsControls(provider, {
      harnesses: { [id]: { options: { reasoningEffort: "xhigh" } } },
    });
    expect(controls.nativeModelLabel).toBe("Native model");
    expect(controls.options[0]).toMatchObject({ currentValue: "xhigh", nativeValue: "high" });
    expect(controls.warnings).toEqual([]);
  });
  it("explains stale models and unsupported option values without offering them", () => {
    const controls = harnessDefaultsControls(provider, {
      harnesses: {
        [id]: { model: "retired", options: { reasoningEffort: "max", removed: "yes" } },
      },
    });
    expect(controls.model?.slug).toBe("native");
    expect(controls.warnings).toHaveLength(3);
    expect(controls.warnings[0]).toContain("retired");
  });
  it("sends Fast off to a reused session without overriding an explicit Fast choice", () => {
    const fast = { type: "boolean" as const, id: "fast", label: "Fast", currentValue: false };
    const explicit = [{ id: "fast", value: true }];
    expect(withDefaultSelectOptions([fast], undefined)).toEqual([{ id: "fast", value: false }]);
    expect(withDefaultSelectOptions([fast], explicit)).toEqual(explicit);
    expect(withDefaultSelectOptions([{ ...fast, currentValue: true }], undefined)).toEqual([]);
  });

  it("does not reapply omitted effort, preserving explicit choices and leaving booleans alone", () => {
    const descriptors = provider.models[0]!.capabilities!.optionDescriptors!;
    expect(withDefaultSelectOptions(descriptors, undefined)).toEqual([]);
    expect(
      withDefaultSelectOptions(descriptors, [{ id: "reasoningEffort", value: "high" }]),
    ).toEqual([{ id: "reasoningEffort", value: "high" }]);
  });
});
