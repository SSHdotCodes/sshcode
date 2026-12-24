import { memoizeText } from "./memoizeText.ts";

/** A picker row identifies a release. Its launch id is always taken from an actual route. */
const snapshot = /[-@](?:\d{4}(?:-?\d{2}-?\d{2})?|(?:rev(?:ision)?|build|snapshot)-?\d+)$/i;
export const pickerReleaseId = memoizeText((id) => {
  const base = id.replace(snapshot, "");
  // An unnumbered name plus a year may itself be a product. A size, tier,
  // quantization, preview or nonzero minor is also a distinct choice.
  const versioned = /\d/.test(base) ? base : id;
  return versioned
    .replace(/^deepseek-v41(?=-|$)/, "deepseek-v4-1")
    .replace(/(\d)-0(?:-\d{1,3})?(?=-[a-z]|$)/, "$1");
});

const brands: Readonly<Record<string, string>> = {
  glm: "GLM",
  gpt: "GPT",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  swe: "SWE",
  mistral: "Mistral",
  qwen: "Qwen",
  kimi: "Kimi",
  openai: "OpenAI",
};

/** Only for ids. Keep the capitalization and wording of a harness's display name. */
export function pickerNameFromId(id: string): string {
  return pickerReleaseId(id)
    .replace(/(\d)-(\d{1,2})(?=-|$)/, "$1.$2")
    .split(/[-_]+/)
    .filter(Boolean)
    .map(
      (word) =>
        brands[word] ??
        (/^\d+[bkm]$/.test(word) ? word.toUpperCase() : word[0]!.toUpperCase() + word.slice(1)),
    )
    .join(" ");
}

const tiers = [
  /\b(?:large|pro|ultra|max|opus)\b/i,
  /\b(?:medium|sonnet)\b/i,
  /\b(?:small|flash|mini|haiku)\b/i,
  /\bnano\b/i,
];
export function pickerRelease(name: string, id: string, releasedAt?: string) {
  // Skip dates and model sizes (e.g. 35B), and accept K3.1, Qwen4 and V4.1.
  const version = /(?:^|[^\d.])(\d{1,2})(?:\.(\d{1,2}))?(?![\d.]|[bkm]\b)/i;
  // A dash-separated date would otherwise lend its month or day as a version.
  const withoutDates = (value: string) => value.replace(/\d{4}-\d{2}(?:-\d{2})?/g, " ");
  const match = version.exec(withoutDates(name)) ?? version.exec(pickerNameFromId(id));
  const tier = tiers.findIndex((pattern) => pattern.test(name));
  return {
    // Adaptive is a router. A Fusion pair's first version belongs to the
    // paired model, so it cannot put that row ahead of a newer SWE.
    kind: name === "Adaptive" ? -1 : name.startsWith("Fusion (") ? 1 : 0,
    date: releasedAt ? Date.parse(releasedAt) || 0 : 0,
    version: match ? Number(match[1]) * 100 + Number(match[2] ?? 0) : 0,
    tier: tier < 0 ? 1 : tier + 1,
  };
}

export function comparePickerReleases(
  left: ReturnType<typeof pickerRelease>,
  right: ReturnType<typeof pickerRelease>,
) {
  if (left.kind !== right.kind) return left.kind - right.kind;
  if (left.date && right.date && left.date !== right.date) return right.date - left.date;
  return right.version - left.version || left.tier - right.tier;
}
