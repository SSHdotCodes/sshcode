import {
  type BooleanProviderOptionDescriptor,
  type ModelCapabilities,
  ProviderDriverKind,
  type ProviderOptionDescriptor,
  type SelectProviderOptionDescriptor,
} from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";

/** Editable mirror of a `ProviderOptionChoice`. `key` is only a React key. */
export interface EditorChoice {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly description?: string;
}

/** Editable mirror of a `ProviderOptionDescriptor`. `key` is only a React key. */
export interface EditorDescriptor {
  readonly key: string;
  readonly type: "select" | "boolean";
  readonly id: string;
  readonly label: string;
  readonly choices: ReadonlyArray<EditorChoice>;
  readonly currentBooleanValue?: boolean | undefined;
  readonly description?: string | undefined;
  /** What a copied option means to the app. The editor has no control for these. */
  readonly meaning?:
    | Pick<SelectProviderOptionDescriptor, "role" | "acpSessionMode">
    | Pick<BooleanProviderOptionDescriptor, "trainsOnContent">
    | undefined;
}

export interface CustomModelDraft {
  readonly slug: string;
  readonly name: string;
  readonly descriptors: ReadonlyArray<EditorDescriptor>;
  /** The model's context size and input types. The editor has no control for these. */
  readonly facts?: Omit<ModelCapabilities, "optionDescriptors"> | undefined;
}

export interface DescriptorPreset {
  readonly id: string;
  readonly label: string;
  readonly type: "select" | "boolean";
  readonly choices?: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>;
}

const EFFORT_CHOICES = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium", isDefault: true },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
] as const;

/**
 * Option ids each adapter actually reads off a turn's model selection, with
 * the usual choices pre-filled. Anything else the user types is stored
 * verbatim but will be ignored by the driver.
 */
export const DESCRIPTOR_PRESETS_BY_KIND: Partial<
  Record<ProviderDriverKind, ReadonlyArray<DescriptorPreset>>
> = {
  [ProviderDriverKind.make("codex")]: [
    { id: "reasoningEffort", label: "Reasoning", type: "select", choices: EFFORT_CHOICES },
    {
      id: "serviceTier",
      label: "Speed",
      type: "select",
      choices: [
        { id: "default", label: "Standard", isDefault: true },
        { id: "fast", label: "Fast" },
      ],
    },
  ],
  [ProviderDriverKind.make("claudeAgent")]: [
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      choices: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
        { id: "xhigh", label: "Extra High" },
        { id: "max", label: "Max" },
      ],
    },
    { id: "fastMode", label: "Fast Mode", type: "boolean" },
    { id: "thinking", label: "Thinking", type: "boolean" },
  ],
  [ProviderDriverKind.make("cursor")]: [
    { id: "reasoning", label: "Reasoning", type: "select", choices: EFFORT_CHOICES },
    { id: "fastMode", label: "Fast Mode", type: "boolean" },
    { id: "thinking", label: "Thinking", type: "boolean" },
  ],
  [ProviderDriverKind.make("grok")]: [
    { id: "reasoningEffort", label: "Reasoning", type: "select", choices: EFFORT_CHOICES },
  ],
  [ProviderDriverKind.make("pi")]: [
    {
      id: "thinking",
      label: "Thinking",
      type: "select",
      choices: [
        { id: "off", label: "Off" },
        { id: "minimal", label: "Minimal" },
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
        { id: "max", label: "Max" },
      ],
    },
  ],
  [ProviderDriverKind.make("opencode")]: [
    { id: "variant", label: "Reasoning", type: "select", choices: EFFORT_CHOICES },
    {
      id: "agent",
      label: "Agent",
      type: "select",
      choices: [
        { id: "build", label: "Build", isDefault: true },
        { id: "plan", label: "Plan" },
      ],
    },
  ],
};

let nextKey = 0;
function newEditorKey(): string {
  nextKey += 1;
  return `k${nextKey}`;
}

export function choiceFromPreset(choice: {
  id: string;
  label: string;
  isDefault?: boolean;
}): EditorChoice {
  return { key: newEditorKey(), id: choice.id, label: choice.label, isDefault: !!choice.isDefault };
}

export function descriptorFromPreset(preset: DescriptorPreset): EditorDescriptor {
  return {
    key: newEditorKey(),
    type: preset.type,
    id: preset.id,
    label: preset.label,
    choices: (preset.choices ?? []).map(choiceFromPreset),
  };
}

export function emptyEditorDescriptor(): EditorDescriptor {
  return { key: newEditorKey(), type: "select", id: "", label: "", choices: [] };
}

export function emptyEditorChoice(): EditorChoice {
  return { key: newEditorKey(), id: "", label: "", isDefault: false };
}

function meaningOf(descriptor: ProviderOptionDescriptor): NonNullable<EditorDescriptor["meaning"]> {
  if (descriptor.type === "boolean") {
    return descriptor.trainsOnContent === undefined
      ? {}
      : { trainsOnContent: descriptor.trainsOnContent };
  }
  return {
    ...(descriptor.role !== undefined ? { role: descriptor.role } : {}),
    ...(descriptor.acpSessionMode !== undefined
      ? { acpSessionMode: descriptor.acpSessionMode }
      : {}),
  };
}

/**
 * Prompt-injected choices (Claude's `ultrathink`) are delivered as prompt text
 * by built-in runtime profiles a custom entry does not have, so they are
 * dropped rather than stored as a plain option value.
 */
function descriptorToEditor(descriptor: ProviderOptionDescriptor): EditorDescriptor {
  const promptInjected = new Set(
    descriptor.type === "select" ? (descriptor.promptInjectedValues ?? []) : [],
  );
  const choices =
    descriptor.type === "select"
      ? descriptor.options.filter((option) => !promptInjected.has(option.id))
      : [];
  const defaultChoice =
    choices.find((option) => option.id === descriptor.currentValue) ??
    choices.find((option) => option.isDefault);
  return {
    key: newEditorKey(),
    type: descriptor.type,
    id: descriptor.id,
    label: descriptor.label,
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    ...(descriptor.type === "boolean" && descriptor.currentValue !== undefined
      ? { currentBooleanValue: descriptor.currentValue }
      : {}),
    meaning: meaningOf(descriptor),
    choices: choices.map((option) => ({
      key: newEditorKey(),
      id: option.id,
      label: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
      isDefault: option === defaultChoice,
    })),
  };
}

export interface KeptModelEdit {
  readonly before: CustomModelDefinition;
  readonly next: CustomModelDefinition;
}

export function draftFromDefinition(
  entry: CustomModelDefinition,
  base?: { entry: CustomModelDefinition; draft: CustomModelDraft },
): CustomModelDraft {
  const { optionDescriptors = [], ...facts } = entry.capabilities ?? {};
  return {
    slug: entry.slug,
    name: entry.name === entry.slug ? "" : entry.name,
    // Reopening an unchanged option with fresh React keys would count it as an edit.
    descriptors: optionDescriptors.map((option, index) =>
      base && Equal.equals(option, base.entry.capabilities?.optionDescriptors?.[index])
        ? base.draft.descriptors[index]!
        : descriptorToEditor(option),
    ),
    facts,
  };
}

/** A retry is still an edit of the model shown before the connection dropped. */
export function openModelEditor(entry: CustomModelDefinition, kept?: KeptModelEdit | null) {
  const opened = { entry, draft: draftFromDefinition(entry) };
  if (!kept) return { opened, draft: opened.draft };
  const before = { entry: kept.before, draft: draftFromDefinition(kept.before) };
  const retry = draftFromDefinition(kept.next, before);
  const merged = resolveCustomModelEdit(retry, before, entry);
  // On conflict keep the original comparison so Save still warns about the other edit.
  return merged
    ? { opened, draft: draftFromDefinition(merged, opened) }
    : { opened: before, draft: retry };
}

/** Claude context choices require runtime suffix mappings that custom entries do not carry. */
export function descriptorsFromCapabilities(
  capabilities: ModelCapabilities | null | undefined,
  driverKind: ProviderDriverKind | null,
): EditorDescriptor[] {
  return (capabilities?.optionDescriptors ?? [])
    .filter((descriptor) => driverKind !== "claudeAgent" || descriptor.id !== "contextWindow")
    .map(descriptorToEditor);
}

/**
 * Validate the draft before saving. Returns the first problem in reading
 * order so the message is actionable, or `null` when the draft is sound.
 */
export function validateDraft(draft: CustomModelDraft): string | null {
  const seenIds = new Set<string>();
  for (const [index, descriptor] of draft.descriptors.entries()) {
    const position = `Option ${index + 1}`;
    const id = descriptor.id.trim();
    if (!id) return `${position} needs an id.`;
    if (seenIds.has(id)) return `${position}: id "${id}" is used twice.`;
    seenIds.add(id);
    if (!descriptor.label.trim()) return `${position} needs a label.`;
    if (descriptor.type !== "select") continue;
    if (descriptor.choices.length === 0) return `${position} needs at least one choice.`;
    const seenChoices = new Set<string>();
    for (const choice of descriptor.choices) {
      const choiceId = choice.id.trim();
      if (!choiceId) return `${position} has a choice without a value.`;
      if (seenChoices.has(choiceId)) {
        return `${position}: choice "${choiceId}" is used twice.`;
      }
      seenChoices.add(choiceId);
    }
  }
  return null;
}

/** Convert a validated draft back into a definition. Blank name → slug. */
export function definitionFromDraft(
  draft: CustomModelDraft,
  edit?: { original: CustomModelDraft; latest: CustomModelDefinition },
): CustomModelDefinition {
  const name =
    edit && draft.name.trim() === edit.original.name.trim()
      ? edit.latest.name
      : draft.name.trim() || draft.slug;
  if (edit && Equal.equals(draft.descriptors, edit.original.descriptors))
    return { ...edit.latest, name };
  const descriptors: ProviderOptionDescriptor[] = draft.descriptors.map((descriptor) => {
    const id = descriptor.id.trim();
    const label = descriptor.label.trim();
    if (descriptor.type === "boolean") {
      return {
        id,
        label,
        type: "boolean",
        ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
        ...(descriptor.currentBooleanValue !== undefined
          ? { currentValue: descriptor.currentBooleanValue }
          : {}),
        ...descriptor.meaning,
      };
    }
    const options = descriptor.choices.map((choice) => ({
      id: choice.id.trim(),
      label: choice.label.trim() || choice.id.trim(),
      ...(choice.description !== undefined ? { description: choice.description } : {}),
      ...(choice.isDefault ? { isDefault: true } : {}),
    }));
    const currentValue = options.find((option) => option.isDefault)?.id;
    return {
      id,
      label,
      type: "select",
      ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
      options,
      ...(currentValue ? { currentValue } : {}),
      ...descriptor.meaning,
    };
  });
  const { optionDescriptors: _, ...facts } = edit?.latest.capabilities ?? {};
  const capabilities: ModelCapabilities = {
    ...(edit ? facts : draft.facts),
    ...(descriptors.length > 0 ? { optionDescriptors: descriptors } : {}),
  };
  return {
    slug: draft.slug,
    name,
    capabilities: Object.keys(capabilities).length > 0 ? capabilities : null,
  };
}

/** Merge edits to different options. A renamed, added or deleted option makes a concurrent
 * option edit ambiguous, so leave the draft open instead of overwriting the other window. */
export function resolveCustomModelEdit(
  draft: CustomModelDraft,
  opened: { entry: CustomModelDefinition; draft: CustomModelDraft },
  latest: CustomModelDefinition,
): CustomModelDefinition | null {
  const next = definitionFromDraft(draft, { original: opened.draft, latest });
  if (latest.name !== opened.entry.name && next.name !== latest.name) return null;

  const before = opened.entry.capabilities?.optionDescriptors ?? [];
  const current = latest.capabilities?.optionDescriptors ?? [];
  const requested = next.capabilities?.optionDescriptors ?? [];
  if (Equal.equals(before, current) || Equal.equals(requested, current)) return next;
  if (before.length !== current.length || before.length !== requested.length) return null;

  const merged: ProviderOptionDescriptor[] = [];
  for (const [index, option] of before.entries()) {
    const theirs = current[index]!;
    const ours = requested[index]!;
    if (option.id !== theirs.id || option.id !== ours.id) return null;
    if (Equal.equals(draft.descriptors[index], opened.draft.descriptors[index])) {
      merged.push(theirs);
    } else if (Equal.equals(option, theirs) || Equal.equals(ours, theirs)) {
      merged.push(ours);
    } else {
      return null;
    }
  }
  return { ...next, capabilities: { ...next.capabilities, optionDescriptors: merged } };
}
