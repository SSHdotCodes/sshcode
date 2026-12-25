import type { ProviderOptionDescriptor } from "@t3tools/contracts";

import { formatModelSlugName } from "@t3tools/shared/model";
import { pickerNameFromId } from "@t3tools/shared/modelPickerRelease";

/** Label a saved pick when its exact row disappeared. Never add it back to the menu. */
export function retainedModelDisplay(
  _instanceId: string | undefined,
  _model: string,
  _rows: ReadonlyArray<{ name: string; aliases?: ReadonlyArray<string> | undefined }> = [],
): { slug: string; name: string; isUnavailable: boolean } | undefined {
  return undefined;
}

/** What can follow a model after a colon: a size, a build, a gateway's variant or an effort. */
const MODEL_TAG =
  /^(?:latest|cloud|instruct|free|beta|extended|thinking|online|nitro|floor|tee|none|minimal|low|medium|high|xhigh|max|(?:e|\d+x)?\d+(?:\.\d+)?[bm](?:[-_.].*)?|q\d.*|fp\d.*|bf16)$/i;
export const isModelTag = (text: string) => MODEL_TAG.test(text);

/**
 * The model in an id that names its route or a tag. The last part of `custom:lab:glm-5.3` is the
 * model; in `gpt-oss:20b`, as Ollama names every model, it only says which build of the one before.
 */
export function modelOfId(id: string): string {
  const parts = id.split("/").at(-1)!.split(":");
  let model = parts.pop()!;
  let tags = "";
  while (parts.length > 0 && isModelTag(model)) {
    if (model.toLowerCase() !== "latest") tags = `-${model}${tags}`;
    model = parts.pop()!;
  }
  return model + tags;
}

/** Match the readable picker label when a harness returns an id or a host note. */
export function modelDisplayLabel(name: string) {
  const label = name.replace(/\s+\([^()]*\bhosted\)$/i, "");
  if (!/^[\w./:-]+$/.test(label) || !/[-_]/.test(label) || /[A-Z]/.test(label)) return label;
  const id = modelOfId(label)
    .replace(/^zai-(?=glm-)/, "")
    .replace(/[._]/g, "-");
  return pickerNameFromId(id) || label;
}

/** The name of a model no account lists any more, read from its id without the gateway's part. */
export function goneModelName(slug: string) {
  const id = /^[\w.:/@+-]+$/.test(slug) ? slug.split("/").at(-1) || slug : slug;
  return modelDisplayLabel(formatModelSlugName(id));
}

function stripLeadingQualifier(value: string, qualifier: string | null | undefined): string {
  const trimmedQualifier = qualifier?.trim();
  if (!trimmedQualifier) return value;
  const escaped = trimmedQualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}(?:\\s*[.:/-]\\s*|\\s+)`, "iu");
  return value.replace(pattern, "").trim() || value;
}

/** The model's name without the sub-provider a row already names. */
export function getDisplayModelName(
  model: { name: string; shortName?: string | undefined; subProvider?: string | undefined },
  options?: { preferShortName?: boolean },
): string {
  const name = options?.preferShortName && model.shortName ? model.shortName : model.name;
  return stripLeadingQualifier(name, model.subProvider);
}

/** The short name used wherever a model is mentioned in passing, such as a divider or a button. */
export function shortModelName(model: Parameters<typeof getDisplayModelName>[0]): string {
  return modelDisplayLabel(getDisplayModelName(model, { preferShortName: true }));
}

export type ReasoningDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type ReasoningChoice = ReasoningDescriptor["options"][number];

// Stops draw in the app's theme colour; only Ultracode, which runs past Max, gets its own warm accent.
// The last field is the effects tier: 1 glows, 2 shimmers, 3 breathes, 4 throws embers.
const LEVELS = [
  ["minimal", "Min", 0],
  ["low", "Low", 0],
  ["medium", "Med", 0],
  ["high", "High", 1],
  ["xhigh", "XHigh", 2],
  ["max", "Max", 3],
  ["ultra", "Ultra", 3],
  ["ultracode", "Ultra", 4],
] as const;
const ACCENTS: Partial<Record<string, string>> = { ultracode: "#EA8C55" };

/** Picked by typing it into the prompt; the picker no longer offers it. */
const HIDDEN_CHOICES = new Set(["ultrathink"]);

// Tier words that say nothing on their own: "Gemini 3.1 Pro" never becomes "Pro 3.1".
const GENERIC_MODEL_WORD =
  /^(?:pro|flash|mini|nano|lite|plus|max|ultra|fast|turbo|preview|instant|high|medium|low)\b/iu;

/**
 * The model's name without the maker or product line its logo already shows, where what is left
 * still reads as a name: "Claude Opus 5.5" reads "Opus 5.5", "GPT-6.2-Sol" "Sol 6.2", "Gemini 4
 * Neon" "Neon 4", "Gemini Helium" "Helium" and "Muse Ember" "Ember". Tiers ("GPT-5.4 Mini", "Gemini 3.1 Pro") and bare
 * versions ("GPT-6.2", "Grok 4.7") keep their names.
 */
export function composerModelName(model: { name: string; shortName?: string | undefined }) {
  const name =
    model.shortName || modelDisplayLabel(model.name).replace(/^(?:Claude|Anthropic) (?=\S)/u, "");
  const versioned = /^(?:GPT|Gemini)[- ](\d+(?:\.\d+)*)[- ](\S.*)$/u.exec(name);
  if (versioned && !GENERIC_MODEL_WORD.test(versioned[2]!)) {
    return `${versioned[2]!.replace(/-/gu, " ")} ${versioned[1]}`;
  }
  // An unversioned line name reads alone too: "Gemini Helium" is "Helium".
  const line = /^(?:Muse|Gemini) ((?!\d)\S.*)$/u.exec(name);
  if (line && !GENERIC_MODEL_WORD.test(line[1]!)) return line[1]!;
  return name;
}

function effortLevelIndex(value: string) {
  const key = value.toLowerCase().replace(/[\s_-]/g, "");
  return LEVELS.findIndex(([id]) => id === (key === "extrahigh" ? "xhigh" : key));
}

export function effortChoiceLabel(choice: ReasoningChoice) {
  return /^(?:extra[ _-]?high|xhigh)$/i.test(choice.label) ? "XHigh" : choice.label;
}

/** Order known ranks across providers while retaining every advertised choice and wire id. */
export function effortChoices(options: ReasoningDescriptor["options"]) {
  const levels = [];
  const otherChoices = [];
  for (const option of options) {
    if (HIDDEN_CHOICES.has(option.id.toLowerCase())) continue;
    const idRank = effortLevelIndex(option.id);
    const rank = idRank === -1 ? effortLevelIndex(option.label) : idRank;
    const level = LEVELS[rank];
    if (level) {
      levels.push({
        ...option,
        rank,
        shortLabel: level[1],
        fx: level[2],
        accent: ACCENTS[level[0]],
      });
    } else otherChoices.push(option);
  }
  levels.sort((a, b) => a.rank - b.rank);
  return { levels, otherChoices };
}

export type EffortDisplay = {
  readonly label: string;
  readonly filledBars: number;
  readonly barCount: number;
  /** Effects tier of the chosen level (see LEVELS). */
  readonly fx: number;
  /** Ultracode's own colour; otherwise the theme colour applies. */
  readonly accent?: string | undefined;
};

export function effortDisplay(
  options: ReasoningDescriptor["options"],
  value: string | boolean | undefined,
  fallbackLabel?: string,
): EffortDisplay | null {
  const { levels } = effortChoices(options);
  const index = levels.findIndex((level) => level.id === value);
  const choice = options.find((option) => option.id === value);
  const label = choice ? effortChoiceLabel(choice) : fallbackLabel;
  if (!label) return null;
  const level = levels[index];
  return {
    label,
    filledBars: index + 1,
    barCount: index === -1 ? 0 : levels.length,
    fx: level?.fx ?? 0,
    accent: level?.accent,
  };
}

const GAUGE_WIDTH = 18;
const GAUGE_STROKE = 2.5;

/**
 * The composer's effort gauge: a half ring whose fill sweeps left to right with the effort, so it
 * reads as a dial rather than the signal bars it used to resemble. Paths share one geometry on
 * every client; the fill is null when no level is chosen.
 */
export function effortGauge({ filledBars, barCount }: EffortDisplay) {
  const radius = (GAUGE_WIDTH - GAUGE_STROKE) / 2;
  const cx = GAUGE_WIDTH / 2;
  const cy = radius + GAUGE_STROKE / 2;
  const round = (value: number) => Math.round(value * 100) / 100;
  const arc = (fraction: number) => {
    const angle = Math.PI * (1 - fraction);
    const x = round(cx + radius * Math.cos(angle));
    const y = round(cy - radius * Math.sin(angle));
    return `M ${round(cx - radius)} ${round(cy)} A ${radius} ${radius} 0 0 1 ${x} ${y}`;
  };
  const fraction = barCount > 0 ? Math.min(1, filledBars / barCount) : 0;
  return {
    width: GAUGE_WIDTH,
    height: cy + GAUGE_STROKE / 2,
    stroke: GAUGE_STROKE,
    track: arc(1),
    fill: fraction > 0 ? arc(fraction) : null,
  };
}
