import type { ProviderOptionDescriptor, RuntimeMode } from "@t3tools/contracts";
import type { findAcpApprovalModes } from "@t3tools/shared/acpComposer";
import { runtimeModeEnforcementLabel } from "@t3tools/shared/runtimeModeEnforcement";

export const RUNTIME_MODE_CHOICES: ReadonlyArray<{
  readonly mode: RuntimeMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "approval-required",
    label: "Supervised",
    description: "Ask before commands and file changes.",
  },
  {
    mode: "auto-accept-edits",
    label: "Auto-accept edits",
    description: "Auto-approve edits, ask before other actions.",
  },
  {
    mode: "auto",
    label: "Auto",
    description: "Supported providers approve routine actions; others still ask.",
  },
  {
    mode: "full-access",
    label: "Full access",
    description: "Allow commands and edits without prompts.",
  },
];

export function runtimeModeChoicesForSupportedModes(
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
  driver: string | undefined,
  approvalModes?: ReturnType<typeof findAcpApprovalModes>,
) {
  const choices =
    supportedRuntimeModes && supportedRuntimeModes.length > 0
      ? RUNTIME_MODE_CHOICES.filter((choice) => supportedRuntimeModes.includes(choice.mode))
      : RUNTIME_MODE_CHOICES;
  const nativeChoices = choices.flatMap((choice) => {
    if (!approvalModes) return [choice];
    const native = approvalModes.approvals[choice.mode];
    return native ? [{ ...choice, description: native.description ?? choice.description }] : [];
  });
  return nativeChoices.map((choice) => ({
    ...choice,
    enforcement: runtimeModeEnforcementLabel(driver, choice.mode),
  }));
}

export function compatibleRuntimeModeForChoices(
  runtimeMode: RuntimeMode,
  choices: ReadonlyArray<{ readonly mode: RuntimeMode }>,
): RuntimeMode {
  return choices.some((choice) => choice.mode === runtimeMode)
    ? runtimeMode
    : (choices[0]?.mode ?? runtimeMode);
}

export function selectableChoices(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
) {
  // Prompt-injected values (ultrathink and friends) are typed into the prompt,
  // not picked. Ultracode is a real option, offered as on desktop.
  const injected = new Set(descriptor.promptInjectedValues ?? []);
  return descriptor.options.filter((option) => !injected.has(option.id));
}
