import { describe, expect, it } from "vite-plus/test";
import {
  ACP_REGISTRY_WIZARD_STEPS,
  ADD_PROVIDER_WIZARD_STEPS,
  LOCAL_ACP_WIZARD_STEPS,
  deriveAvailableInstanceId,
  getProviderIdentityDraft,
  isConfiguredAcpRegistryAgent,
  resolveAcpRegistryWizardNavigation,
  resolveWizardNavigation,
  updateProviderIdentityDraft,
  type ProviderIdentityDraft,
} from "./AddProviderInstanceDialog.logic";

describe("wizard step constants", () => {
  it("ADD_PROVIDER_WIZARD_STEPS has 3 steps", () => {
    expect(ADD_PROVIDER_WIZARD_STEPS).toEqual(["Provider", "Identity", "Config"]);
  });

  it("ACP_REGISTRY_WIZARD_STEPS has 3 steps", () => {
    expect(ACP_REGISTRY_WIZARD_STEPS).toEqual(["Provider", "Identity", "Sign in"]);
  });

  it("LOCAL_ACP_WIZARD_STEPS has 2 steps", () => {
    expect(LOCAL_ACP_WIZARD_STEPS).toEqual(["Provider", "Identity"]);
  });
});

describe("getProviderIdentityDraft", () => {
  it("returns existing draft for known driver", () => {
    const drafts: Record<string, ProviderIdentityDraft> = {
      codex: { label: "My Codex", accentColor: "blue", instanceIdOverride: "my-codex" },
    };
    expect(getProviderIdentityDraft(drafts, "codex")).toEqual({
      label: "My Codex",
      accentColor: "blue",
      instanceIdOverride: "my-codex",
    });
  });

  it("returns empty draft for unknown driver", () => {
    const drafts: Record<string, ProviderIdentityDraft> = {};
    expect(getProviderIdentityDraft(drafts, "unknown")).toEqual({
      label: "",
      accentColor: "",
      instanceIdOverride: null,
    });
  });

  it("returns empty draft for empty drafts record", () => {
    expect(getProviderIdentityDraft({}, "codex")).toEqual({
      label: "",
      accentColor: "",
      instanceIdOverride: null,
    });
  });
});

describe("updateProviderIdentityDraft", () => {
  it("adds new draft for unknown driver", () => {
    const drafts: Record<string, ProviderIdentityDraft> = {};
    const result = updateProviderIdentityDraft(drafts, "codex", { label: "My Codex" });
    expect(result.codex).toEqual({
      label: "My Codex",
      accentColor: "",
      instanceIdOverride: null,
    });
  });

  it("updates existing draft partially", () => {
    const drafts: Record<string, ProviderIdentityDraft> = {
      codex: { label: "Old", accentColor: "red", instanceIdOverride: "old-id" },
    };
    const result = updateProviderIdentityDraft(drafts, "codex", { label: "New" });
    expect(result.codex).toEqual({
      label: "New",
      accentColor: "red",
      instanceIdOverride: "old-id",
    });
  });

  it("preserves other drivers", () => {
    const drafts: Record<string, ProviderIdentityDraft> = {
      codex: { label: "Codex", accentColor: "blue", instanceIdOverride: null },
      claude: { label: "Claude", accentColor: "green", instanceIdOverride: null },
    };
    const result = updateProviderIdentityDraft(drafts, "codex", { label: "Updated" });
    expect(result.codex!.label).toBe("Updated");
    expect(result.claude!.label).toBe("Claude");
  });

  it("does not mutate the original drafts", () => {
    const drafts: Record<string, ProviderIdentityDraft> = {
      codex: { label: "Old", accentColor: "red", instanceIdOverride: null },
    };
    updateProviderIdentityDraft(drafts, "codex", { label: "New" });
    expect(drafts.codex!.label).toBe("Old");
  });

  it("can set instanceIdOverride to null", () => {
    const drafts: Record<string, ProviderIdentityDraft> = {
      codex: { label: "Codex", accentColor: "blue", instanceIdOverride: "some-id" },
    };
    const result = updateProviderIdentityDraft(drafts, "codex", { instanceIdOverride: null });
    expect(result.codex!.instanceIdOverride).toBeNull();
  });
});

describe("deriveAvailableInstanceId", () => {
  it("returns base when not in existing set", () => {
    const derive = (label: string) => label.toLowerCase().replace(/\s+/g, "-");
    expect(deriveAvailableInstanceId(derive, "My Provider", new Set())).toBe("my-provider");
  });

  it("returns empty string when derive returns empty", () => {
    const derive = () => "";
    expect(deriveAvailableInstanceId(derive, "My Provider", new Set())).toBe("");
  });

  it("appends _2 when base is taken", () => {
    const derive = (label: string) => label.toLowerCase().replace(/\s+/g, "-");
    expect(deriveAvailableInstanceId(derive, "My Provider", new Set(["my-provider"]))).toBe(
      "my-provider_2",
    );
  });

  it("appends _3 when base and _2 are taken", () => {
    const derive = (label: string) => label.toLowerCase().replace(/\s+/g, "-");
    expect(
      deriveAvailableInstanceId(derive, "My Provider", new Set(["my-provider", "my-provider_2"])),
    ).toBe("my-provider_3");
  });

  it("truncates base to fit 64-char limit with suffix", () => {
    const longBase = "a".repeat(70);
    const derive = () => longBase;
    const existing = new Set([longBase]);
    const result = deriveAvailableInstanceId(derive, "label", existing);
    // suffix is "_2" (2 chars), so base is truncated to 62 chars
    expect(result).toBe("a".repeat(62) + "_2");
    expect(result.length).toBe(64);
  });

  it("handles very long suffix numbers", () => {
    const derive = () => "base";
    const existing = new Set(["base"]);
    for (let i = 2; i <= 10; i++) {
      existing.add(`base_${i}`);
    }
    expect(deriveAvailableInstanceId(derive, "label", existing)).toBe("base_11");
  });

  it("finds first available suffix even with gaps", () => {
    const derive = () => "base";
    const existing = new Set(["base", "base_2", "base_4"]);
    expect(deriveAvailableInstanceId(derive, "label", existing)).toBe("base_3");
  });
});

describe("isConfiguredAcpRegistryAgent", () => {
  it("returns true for matching acpRegistry instance with non-local source", () => {
    const instances = {
      inst1: {
        driver: "acpRegistry",
        config: { source: "registry", agentId: "my-agent" },
      },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(true);
  });

  it("returns false for non-acpRegistry driver", () => {
    const instances = {
      inst1: {
        driver: "codex",
        config: { source: "registry", agentId: "my-agent" },
      },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(false);
  });

  it("returns false for local source", () => {
    const instances = {
      inst1: {
        driver: "acpRegistry",
        config: { source: "local", agentId: "my-agent" },
      },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(false);
  });

  it("returns false for missing config", () => {
    const instances = {
      inst1: { driver: "acpRegistry" },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(false);
  });

  it("returns false for null config", () => {
    const instances = {
      inst1: { driver: "acpRegistry", config: null },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(false);
  });

  it("returns false for non-object config", () => {
    const instances = {
      inst1: { driver: "acpRegistry", config: "string" },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(false);
  });

  it("returns false for mismatched agentId", () => {
    const instances = {
      inst1: {
        driver: "acpRegistry",
        config: { source: "registry", agentId: "other-agent" },
      },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(false);
  });

  it("returns true when any instance matches", () => {
    const instances = {
      inst1: { driver: "codex", config: { agentId: "my-agent" } },
      inst2: {
        driver: "acpRegistry",
        config: { source: "registry", agentId: "my-agent" },
      },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(true);
  });

  it("returns false for empty instances", () => {
    expect(isConfiguredAcpRegistryAgent({}, "my-agent")).toBe(false);
  });

  it("returns false when agentId is missing from config", () => {
    const instances = {
      inst1: {
        driver: "acpRegistry",
        config: { source: "registry" },
      },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "my-agent")).toBe(false);
  });
});

describe("resolveWizardNavigation", () => {
  it("navigates forward within bounds when no errors", () => {
    const result = resolveWizardNavigation(0, 1, 3, { instanceIdError: null });
    expect(result).toEqual({ kind: "navigate", step: 1 });
  });

  it("navigates backward when no errors", () => {
    const result = resolveWizardNavigation(2, 0, 3, { instanceIdError: null });
    expect(result).toEqual({ kind: "navigate", step: 0 });
  });

  it("clamps requestedStep to valid range (negative)", () => {
    const result = resolveWizardNavigation(1, -5, 3, { instanceIdError: null });
    expect(result).toEqual({ kind: "navigate", step: 0 });
  });

  it("clamps requestedStep to valid range (too large)", () => {
    const result = resolveWizardNavigation(0, 99, 3, { instanceIdError: null });
    expect(result).toEqual({ kind: "navigate", step: 2 });
  });

  it("blocks forward navigation past identity when instanceIdError is set", () => {
    const result = resolveWizardNavigation(0, 2, 3, { instanceIdError: "ID required" });
    expect(result).toEqual({ kind: "blocked", step: 1, error: "ID required" });
  });

  it("blocks forward navigation past identity when skipping directly", () => {
    const result = resolveWizardNavigation(0, 2, 3, { instanceIdError: "ID required" });
    expect(result.kind).toBe("blocked");
    expect(result.step).toBe(1);
  });

  it("allows backward navigation even with instanceIdError", () => {
    const result = resolveWizardNavigation(2, 0, 3, { instanceIdError: "ID required" });
    expect(result).toEqual({ kind: "navigate", step: 0 });
  });

  it("allows navigation within identity step even with instanceIdError", () => {
    const result = resolveWizardNavigation(0, 1, 3, { instanceIdError: "ID required" });
    expect(result).toEqual({ kind: "navigate", step: 1 });
  });

  it("allows navigation from identity to config when no error", () => {
    const result = resolveWizardNavigation(1, 2, 3, { instanceIdError: null });
    expect(result).toEqual({ kind: "navigate", step: 2 });
  });

  it("blocks when prerequisite error is set", () => {
    const result = resolveWizardNavigation(0, 2, 3, {
      instanceIdError: null,
      prerequisite: { step: 0, error: "Selection required" },
    });
    expect(result).toEqual({ kind: "blocked", step: 0, error: "Selection required" });
  });

  it("allows navigation when prerequisite error is null", () => {
    const result = resolveWizardNavigation(0, 2, 3, {
      instanceIdError: null,
      prerequisite: { step: 0, error: null },
    });
    expect(result).toEqual({ kind: "navigate", step: 2 });
  });

  it("uses custom identityStep", () => {
    const result = resolveWizardNavigation(1, 2, 4, {
      instanceIdError: "ID required",
      identityStep: 1,
    });
    expect(result).toEqual({ kind: "blocked", step: 1, error: "ID required" });
  });

  it("handles stepCount of 1", () => {
    const result = resolveWizardNavigation(0, 0, 1, { instanceIdError: null });
    expect(result).toEqual({ kind: "navigate", step: 0 });
  });

  it("handles stepCount of 0", () => {
    const result = resolveWizardNavigation(0, 0, 0, { instanceIdError: null });
    expect(result).toEqual({ kind: "navigate", step: 0 });
  });

  it("blocks at prerequisite step when currentStep is before prerequisite", () => {
    const result = resolveWizardNavigation(0, 2, 3, {
      instanceIdError: null,
      prerequisite: { step: 1, error: "Prereq failed" },
    });
    expect(result).toEqual({ kind: "blocked", step: 1, error: "Prereq failed" });
  });

  it("allows navigation when already past prerequisite step", () => {
    const result = resolveWizardNavigation(2, 2, 3, {
      instanceIdError: null,
      prerequisite: { step: 1, error: "Prereq failed" },
    });
    expect(result).toEqual({ kind: "navigate", step: 2 });
  });
});

describe("resolveAcpRegistryWizardNavigation", () => {
  it("navigates forward when no errors", () => {
    const result = resolveAcpRegistryWizardNavigation(0, 1, {
      instanceIdError: null,
      selectionError: null,
    });
    expect(result).toEqual({ kind: "navigate", step: 1 });
  });

  it("blocks when selectionError is set", () => {
    const result = resolveAcpRegistryWizardNavigation(0, 2, {
      instanceIdError: null,
      selectionError: "Select an agent",
    });
    expect(result).toEqual({ kind: "blocked", step: 0, error: "Select an agent" });
  });

  it("blocks when instanceIdError is set and moving past identity", () => {
    const result = resolveAcpRegistryWizardNavigation(1, 2, {
      instanceIdError: "ID required",
      selectionError: null,
    });
    expect(result).toEqual({ kind: "blocked", step: 1, error: "ID required" });
  });

  it("allows backward navigation with errors", () => {
    const result = resolveAcpRegistryWizardNavigation(2, 0, {
      instanceIdError: "ID required",
      selectionError: "Select an agent",
    });
    expect(result).toEqual({ kind: "navigate", step: 0 });
  });

  it("clamps to ACP registry step count (3 steps, max index 2)", () => {
    const result = resolveAcpRegistryWizardNavigation(0, 99, {
      instanceIdError: null,
      selectionError: null,
    });
    expect(result).toEqual({ kind: "navigate", step: 2 });
  });
});
