import {
  EFFORT_LEVEL,
  type ServerProvider,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts";
import {
  isReasoningOptionId,
  isReasoningSelectDescriptor,
  RANKED_REASONING_EFFORTS,
} from "@t3tools/shared/model";

export const AGENT_EFFORT_GUIDANCE =
  'Effort defaults to the level the user uses on that model. Keep it unless the user names one ("Astra Persistent": options {reasoningEffort:"persistent"}) or you have a very specific reason.';

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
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

const NEGATION = /\b(?:not|no|never|without|avoid|instead|rather)\b|n['’]t\b/u;

/**
 * A mode outside the usual levels, such as Codex's Persistent, never runs unless it is picked. An
 * agent that writes "Astra Persistent" in its title or reason but sets no option means that mode.
 */
export function namedReasoningMode(
  model: string,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  words: ReadonlyArray<string | undefined>,
): ProviderOptionSelection | undefined {
  const reasoning = descriptors?.find(isReasoningSelectDescriptor);
  // "gpt-6.3-astra" is Astra and "claude-opus-5-6" is Opus.
  const family = model.match(/[a-z]{3,}/giu)?.at(-1);
  if (reasoning === undefined || family === undefined) return;
  const text = words.join("\n").toLowerCase();
  const mode = reasoning.options.find(({ id }) => {
    if (!/^[a-z]{4,}$/u.test(id) || id === "default" || RANKED_REASONING_EFFORTS.has(id))
      return false;
    const name = `\\b${family.toLowerCase()}(?:[ -][\\d.]+)?[ (:,-]{1,2}${id}\\b`;
    return [...text.matchAll(new RegExp(name, "gu"))].some(({ 0: found, index }) => {
      // "Astra, not Astra Persistent" and "Astra Persistent isn't needed" ask for the usual level.
      const before = text
        .slice(0, index)
        .split(/[.,:;!?]\s|\n/u)
        .at(-1)!;
      const after = text.slice(index + found.length).split(/[.,:;!?)](?:\s|$)|\n/u)[0]!;
      return !NEGATION.test(before) && !NEGATION.test(after);
    });
  });
  return mode && { id: reasoning.id, value: mode.id };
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

/**
 * Checks requested option selections for duplicates and, when the model
 * advertises option descriptors, against those descriptors. Models without
 * descriptors skip the descriptor checks (mirroring how model slugs are only
 * validated when the provider advertises models), but duplicate ids always
 * fail: downstream consumers disagree on whether the first or last value of
 * a duplicated id wins.
 */
export function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}
