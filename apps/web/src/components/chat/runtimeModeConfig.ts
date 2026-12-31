import type { RuntimeMode } from "@t3tools/contracts";
import { runtimeModeEnforcementLabel } from "@t3tools/shared/runtimeModeEnforcement";
import { type LucideIcon, LockIcon, LockOpenIcon, PenLineIcon, SparklesIcon } from "lucide-react";

export const runtimeModeConfig: Record<
  RuntimeMode,
  { label: string; description: string; icon: LucideIcon }
> = {
  "approval-required": {
    label: "Supervised",
    description: "Ask before commands and file changes.",
    icon: LockIcon,
  },
  "auto-accept-edits": {
    label: "Auto-accept edits",
    description: "Auto-approve edits, ask before other actions.",
    icon: PenLineIcon,
  },
  auto: {
    label: "Auto",
    description: "Supported providers approve routine actions; others still ask.",
    icon: SparklesIcon,
  },
  "full-access": {
    label: "Full access",
    description: "Allow commands and edits without prompts.",
    icon: LockOpenIcon,
  },
};

export const runtimeModeOptions = Object.keys(runtimeModeConfig) as RuntimeMode[];

/** Keep each option's full description for screen readers, but show a common warning once. */
export function commonRuntimeModeNotice(driver: string) {
  const note = runtimeModeEnforcementLabel(driver, "full-access");
  return runtimeModeOptions.every((mode) =>
    runtimeModeEnforcementLabel(driver, mode).endsWith(note),
  )
    ? note
    : null;
}
