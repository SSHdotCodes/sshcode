import { PROVIDER_DISPLAY_NAMES, type ProviderDriverKind } from "@t3tools/contracts";

import { GATEWAY_LABELS, MAKERS } from "./modelMakers.ts";
import { privacyLabel } from "./privacy.ts";
import { AGENT_TOKEN_HARNESS_LABELS } from "./state/agentBehavior.ts";

/** The harnesses, gateways and makers everybody knows: the rest of a label a person chose. */
const PUBLIC_NAMES = new Set(
  [
    ...Object.values(AGENT_TOKEN_HARNESS_LABELS),
    ...Object.values(PROVIDER_DISPLAY_NAMES),
    ...Object.values(GATEWAY_LABELS),
    ...MAKERS.flatMap(({ label, aliases }) => [label, ...(aliases ?? [])]),
    "Kimi Code",
    "MiniMax Code",
    "Mistral cloud",
    "ModelScope",
    "Open models",
    "Vertex",
  ].map((name) => name?.toLowerCase()),
);

/**
 * An account's or route's name. While names are hidden "Codex" and "OpenCode · OpenRouter" stay,
 * and of "Pi · Work" only the part a person chose is replaced. A route itself never changes.
 */
export function privateAccountLabel(
  hidden: boolean,
  instanceId: string,
  label: string,
  driver?: ProviderDriverKind,
): string {
  if (!hidden) return label;
  const standIn = privacyLabel(hidden, "Account", instanceId, label);
  const shown = label
    .split(" · ")
    .map((part) => (part === driver || PUBLIC_NAMES.has(part.toLowerCase()) ? part : standIn));
  return [...new Set(shown)].join(" · ");
}
