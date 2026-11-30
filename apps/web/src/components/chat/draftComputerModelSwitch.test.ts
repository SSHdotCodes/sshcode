import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  draftComputerModelFallbackMessage,
  resolveDraftComputerModel,
} from "./draftComputerModelSwitch";

const project = { id: ProjectId.make("scratch"), defaultModelSelection: null };
const tower = EnvironmentId.make("tower");
const mac = EnvironmentId.make("mac");
const codex = ProviderInstanceId.make("codex");
const work = ProviderInstanceId.make("codex_work");
const claude = ProviderInstanceId.make("claudeAgent");
const original: ModelSelection = {
  instanceId: codex,
  model: "gpt",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "fastMode", value: true },
  ],
};
const effort = {
  id: "reasoningEffort",
  label: "Effort",
  type: "select",
  options: [{ id: "high", label: "High" }],
};
const fast = { id: "fastMode", label: "Fast", type: "boolean" };

function provider(instanceId: ProviderInstanceId, options = [effort, fast]) {
  return {
    instanceId,
    driver: instanceId === claude ? "claudeAgent" : "codex",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    isHarnessDefault: instanceId === claude,
    models:
      instanceId === claude
        ? [{ slug: "opus", name: "Opus", isDefault: true }]
        : [{ slug: "gpt", name: "GPT", capabilities: { optionDescriptors: options } }],
  } as unknown as ServerProvider;
}

function config(...providers: ServerProvider[]) {
  return {
    providers,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [work]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
      },
    },
  };
}

describe("switching the computer in a new chat", () => {
  it("keeps the exact instance and both supported options", () => {
    expect(
      resolveDraftComputerModel(
        config(provider(work), provider(codex)),
        project,
        original,
        "codex",
        null,
      ),
    ).toEqual({
      kind: "matched",
      selection: original,
    });
  });

  it("finds the same driver's model on a different account and keeps only supported options", () => {
    expect(
      resolveDraftComputerModel(config(provider(work, [effort])), project, original, "codex", null),
    ).toEqual({
      kind: "matched",
      selection: {
        instanceId: work,
        model: "gpt",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    });
  });

  it("names the target's default and clears the notice after a model or computer change", () => {
    const result = resolveDraftComputerModel(
      config(provider(claude)),
      project,
      original,
      "codex",
      null,
    );
    const selection = { instanceId: claude, model: "opus" };
    expect(result).toEqual({ kind: "fallback", selection });
    const note = {
      environmentId: tower,
      computerLabel: "Tower",
      modelLabel: "GPT",
      fallbackLabel: "Opus",
      selection,
    };
    expect(draftComputerModelFallbackMessage(note, tower, selection)).toBe(
      "GPT isn't set up on Tower. Using Opus.",
    );
    expect(draftComputerModelFallbackMessage(note, mac, selection)).toBeNull();
    expect(
      draftComputerModelFallbackMessage(note, tower, { ...selection, model: "sonnet" }),
    ).toBeNull();
  });
});
