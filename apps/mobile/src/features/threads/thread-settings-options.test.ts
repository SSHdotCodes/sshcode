import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { runtimeModeChoicesForSupportedModes, selectableChoices } from "./thread-settings-options";

const effortDescriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
  id: "effort",
  label: "Reasoning",
  type: "select",
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
    { id: "ultrathink", label: "Ultrathink" },
    { id: "ultracode", label: "Ultracode" },
  ],
  currentValue: "high",
  promptInjectedValues: ["ultrathink"],
};

describe("selectableChoices", () => {
  it("hides prompt-injected choices, keeping Ultracode and declared order", () => {
    expect(selectableChoices(effortDescriptor).map((choice) => choice.id)).toEqual([
      "low",
      "medium",
      "high",
      "ultracode",
    ]);
  });
});

describe("runtimeModeChoicesForSupportedModes", () => {
  it("keeps controls usable when forward-compatible decoding removes every advertised mode", () => {
    expect(runtimeModeChoicesForSupportedModes([], "codex")).toHaveLength(4);
  });

  it.each([
    ["codex", "Codex sandbox: commands can read, not write.", "No sandbox."],
    ["claudeAgent", "Approvals only; SSHCode adds no OS sandbox.", "SSHCode adds no OS sandbox."],
    ["cursor", "Cursor's shell sandbox is on.", "No sandbox."],
    ["muse", "Muse's shell sandbox is on.", "No sandbox."],
  ])("describes enforcement for the supported %s modes", (driver, supervised, fullAccess) => {
    const choices = runtimeModeChoicesForSupportedModes(
      ["approval-required", "full-access"],
      driver,
    );
    expect(choices.map(({ mode, enforcement }) => [mode, enforcement])).toEqual([
      ["approval-required", supervised],
      ["full-access", fullAccess],
    ]);
  });
});
