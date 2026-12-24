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
  draftComputerUsedModels,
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

describe("a new chat's model on a computer where its own is not set up", () => {
  const muse = ProviderInstanceId.make("muse");
  const wonder: ModelSelection = { instanceId: muse, model: "wonder" };
  // Muse installed but signed out: it lists one placeholder model and is the default harness.
  const signedOutMuse = {
    instanceId: muse,
    driver: "muse",
    enabled: true,
    installed: true,
    auth: { status: "unauthenticated" },
    isHarnessDefault: true,
    models: [{ slug: "default", name: "default" }],
  } as unknown as ServerProvider;
  const defaults = { defaultHarness: muse, harnesses: {} };

  it("keeps a deliberate mode across computers but never imports it from a fallback chat", () => {
    const projected = {
      ...effort,
      effortSource: "harness",
      currentValue: "xhigh",
      options: [
        { id: "persistent", label: "Persistent" },
        { id: "xhigh", label: "Extra High" },
      ],
    };
    const target = config(provider(work, [projected, fast]));
    const speed = { id: "fastMode", value: true };
    const selection = { ...original, options: [{ id: effort.id, value: "persistent" }, speed] };
    expect(resolveDraftComputerModel(target, project, selection, "codex", defaults)).toEqual({
      kind: "matched",
      selection: { ...selection, instanceId: work },
    });
    expect(
      resolveDraftComputerModel(target, project, wonder, "muse", defaults, [
        { selection, driver: "codex" },
      ]),
    ).toEqual({
      kind: "fallback",
      selection: { instanceId: work, model: original.model, options: [speed] },
    });
  });

  it("never lands on the signed-out harness, even as that computer's default", () => {
    expect(
      resolveDraftComputerModel(
        config(signedOutMuse, provider(codex), provider(claude)),
        project,
        wonder,
        "muse",
        defaults,
      ),
    ).toEqual({ kind: "fallback", selection: { instanceId: claude, model: "opus" } });
  });

  it("prefers a model the owner starts chats with, on that computer's account of it", () => {
    // The Mac's account is called `codex`; this computer has the same harness as `codex_work`.
    const used = [
      { selection: { instanceId: ProviderInstanceId.make("pi_open"), model: "glm" }, driver: "pi" },
      {
        selection: {
          instanceId: codex,
          model: "gpt",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        driver: "codex",
      },
      { selection: { instanceId: claude, model: "opus" }, driver: "claudeAgent" },
    ];
    expect(
      resolveDraftComputerModel(
        config(signedOutMuse, provider(claude), provider(work)),
        project,
        wonder,
        "muse",
        defaults,
        used,
      ),
    ).toEqual({
      kind: "fallback",
      selection: {
        instanceId: work,
        model: "gpt",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    });
  });

  it("ranks what the owner starts chats with, not what subagents ran", () => {
    const now = Date.parse("2026-11-30T12:00:00Z");
    const chat = (createdBy: string, daysAgo: number, modelSelection: ModelSelection) => ({
      environmentId: mac,
      source: { createdBy },
      createdAt: new Date(now - daysAgo * 86_400_000).toISOString(),
      modelSelection,
    });
    const opus: ModelSelection = { instanceId: claude, model: "opus" };
    const gpt: ModelSelection = { instanceId: codex, model: "gpt" };
    expect(
      draftComputerUsedModels(
        [
          chat("user", 1, opus),
          chat("user", 2, opus),
          chat("user", 1, gpt),
          chat("agent", 0, wonder),
          chat("agent", 0, wonder),
          chat("agent", 0, wonder),
        ],
        new Map([[mac, { providers: [provider(claude)] }]]),
        now,
      ),
    ).toEqual([
      { selection: opus, driver: "claudeAgent" },
      { selection: gpt, driver: null },
    ]);
  });
});
