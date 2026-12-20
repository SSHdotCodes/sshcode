import {
  EFFORT_LEVEL,
  type ServerProvider,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts";
import { isReasoningOptionId, isReasoningSelectDescriptor } from "@t3tools/shared/model";

export const AGENT_EFFORT_GUIDANCE =
  "Effort defaults to the level the user uses on that model. Keep it unless you have a very specific reason.";

export function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || provider.models.some((entry) => entry.slug === model))
    return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

/** Leave an omitted effort open until turn start on the destination computer.
 * Explicit options and legacy Antigravity suffixes take precedence. */
export function agentTargetOptions(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  explicit: ReadonlyArray<ProviderOptionSelection> | undefined,
  inherited: ReadonlyArray<ProviderOptionSelection> | undefined,
  suffix?: ProviderOptionSelection,
) {
  // A paired catalog may be older than the user's latest choice. Do not
  // turn a previous child's effort into an explicit override on the wire.
  const retained = inherited?.filter((option) => {
    if (typeof option.value !== "string") return true;
    const descriptor = descriptors?.find((entry) => entry.id === option.id);
    if (descriptor) return !isReasoningSelectDescriptor(descriptor);
    return !isReasoningOptionId(option.id) || !EFFORT_LEVEL.test(option.value);
  });
  const options = explicit ?? (retained?.length ? retained : undefined);
  if (!suffix || explicit?.length === 0) return options;
  const values = new Map((explicit === undefined ? (options ?? []) : []).map((o) => [o.id, o]));
  values.set(suffix.id, suffix);
  for (const option of explicit ?? []) values.set(option.id, option);
  return [...values.values()];
}
