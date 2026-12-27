import {
  type CustomModelSetting,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  ModelCapabilities,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { copySorted } from "./Array.ts";

const DEFAULT_PROVIDER_DRIVER_KIND = ProviderDriverKind.make("codex");

const REASONING_SELECT_IDS: ReadonlySet<string> = new Set([
  "reasoningEffort",
  "reasoning_effort",
  "reasoning",
  "effort",
  "variant",
  "thinking",
  "thinking_level",
  "thought_level",
]);

export function isReasoningOptionId(id: string): boolean {
  return REASONING_SELECT_IDS.has(id);
}

/** Codex modes outside this depth scale (such as Persistent) require an explicit pick. */
export const RANKED_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const THINKING_LEVELS = ["off", ...RANKED_REASONING_EFFORTS];

export function isThinkingLevel(value: string): boolean {
  return THINKING_LEVELS.includes(value);
}

/** Order advertised choices by the fallback policy for a saved thinking level. */
export function thinkingLevelCandidates(requested: string, supported: readonly string[]): string[] {
  const index = THINKING_LEVELS.indexOf(requested);
  const ranked: string[] = [];
  if (index >= 0) {
    for (let lower = index - 1; lower >= 0; lower--) ranked.push(THINKING_LEVELS[lower]!);
    ranked.push(...THINKING_LEVELS.slice(index + 1));
  }
  // Turning thinking off is never a fallback for a level that asked for some.
  const offLevels = ["off", "none"];
  const allowOff = offLevels.includes(requested);
  return [...new Set([requested, ...ranked, ...supported])].filter(
    (level) => supported.includes(level) && (allowOff || !offLevels.includes(level)),
  );
}

export function thinkingFallbackNotice(
  requested: string,
  actual: string | undefined,
  harness: string,
) {
  return `Thinking level ${requested} isn't available on ${harness} here. Using ${actual ?? "the session default"}.`;
}

/** The model's reasoning control: a known effort id, or a select marked as reasoning. */
export function isReasoningSelectDescriptor(
  descriptor: ProviderOptionDescriptor,
): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> {
  return (
    descriptor.type === "select" &&
    (descriptor.role === "reasoning" || isReasoningOptionId(descriptor.id))
  );
}

/** Name only an explicit effort choice; an omitted choice keeps the provider's default. */
export function getExplicitModelEffortLabel(
  selection: ModelSelection | null | undefined,
  caps?: ModelCapabilities | null,
): string | undefined {
  const descriptors = caps?.optionDescriptors ?? [];
  const option = selection?.options?.find(
    (option) =>
      typeof option.value === "string" &&
      (isReasoningOptionId(option.id) ||
        descriptors.some((d) => d.id === option.id && isReasoningSelectDescriptor(d))),
  );
  if (!option || typeof option.value !== "string") return undefined;
  const descriptor = descriptors.find((d) => d.id === option.id && isReasoningSelectDescriptor(d));
  return descriptor?.type === "select"
    ? (descriptor.options.find((choice) => choice.id === option.value)?.label ?? option.value)
    : option.value;
}

/** Choose the command for a model change against the thread's current provider instance. */
export function modelSelectionCommandType(
  currentInstanceId: ProviderInstanceId,
  selection: ModelSelection,
) {
  return currentInstanceId === selection.instanceId
    ? ("thread.model-selection.set" as const)
    : ("provider.switch" as const);
}

export interface SelectableModelOption {
  slug: string;
  name: string;
  aliases?: ReadonlyArray<string> | undefined;
}

/** Never borrow a sibling's context. In particular an output limit isn't a window. */
export function reportedContextWindow(model: unknown): number | undefined {
  if (typeof model !== "object" || model === null) return undefined;
  const m = model as Record<string, unknown>;
  const meta = (value: unknown, key: string) =>
    typeof value === "object" && value !== null ? (Reflect.get(value, key) as unknown) : undefined;
  for (const key of [
    "contextWindow",
    "context_window",
    "contextWindowTokens",
    "contextLength",
    "maxContextTokens",
    "maxContextWindow",
    "context_window_tokens",
    "max_context_tokens",
    "context_length",
  ]) {
    for (const v of [m[key], meta(m._meta, key), meta(m.capabilities, key)]) {
      if (typeof v === "number" && Number.isSafeInteger(v) && v >= 256 && v <= 1_000_000_000)
        return v;
    }
  }
  const limit = meta(m.limit, "context") ?? meta(m.limits, "context");
  return typeof limit === "number" &&
    Number.isSafeInteger(limit) &&
    limit >= 256 &&
    limit <= 1_000_000_000
    ? limit
    : undefined;
}

export function createModelCapabilities(input: {
  contextWindow?: number | undefined;
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  imageInput?: boolean | undefined;
  audioInput?: boolean | undefined;
}): ModelCapabilities {
  return {
    optionDescriptors: input.optionDescriptors.map(cloneDescriptor),
    ...(input.contextWindow === undefined ? {} : { contextWindow: input.contextWindow }),
    ...(input.imageInput === undefined ? {} : { imageInput: input.imageInput }),
    ...(input.audioInput === undefined ? {} : { audioInput: input.audioInput }),
  };
}

function getRawSelectionValueById(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  const selection = selections?.find((candidate) => candidate.id === id);
  return selection?.value;
}

function getProviderOptionSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  return getRawSelectionValueById(selections, id);
}

export function getProviderOptionStringSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "string" ? value : undefined;
}

export function getProviderOptionBooleanSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): boolean | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "boolean" ? value : undefined;
}

export function getModelSelectionStringOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): string | undefined {
  return getProviderOptionStringSelectionValue(modelSelection?.options, id);
}

export function getModelSelectionBooleanOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): boolean | undefined {
  return getProviderOptionBooleanSelectionValue(modelSelection?.options, id);
}

function canonicalModelSelectionOptions(
  modelSelection: ModelSelection,
): ReadonlyArray<readonly [id: string, value: string | boolean]> {
  return copySorted(
    (modelSelection.options ?? []).map(
      (selection): readonly [id: string, value: string | boolean] => [
        selection.id,
        selection.value,
      ],
    ),
    // Stable sort: readers use the first entry for an id, so same-id order must survive.
    ([leftId], [rightId]) => (leftId < rightId ? -1 : leftId > rightId ? 1 : 0),
  );
}

/**
 * Compares the complete provider selection while treating option ordering and
 * an omitted empty option list as presentation details.
 */
export function modelSelectionsEqual(left: ModelSelection, right: ModelSelection): boolean {
  if (left.instanceId !== right.instanceId || left.model !== right.model) {
    return false;
  }
  const leftOptions = canonicalModelSelectionOptions(left);
  const rightOptions = canonicalModelSelectionOptions(right);
  return (
    leftOptions.length === rightOptions.length &&
    leftOptions.every(
      ([id, value], index) => id === rightOptions[index]?.[0] && value === rightOptions[index]?.[1],
    )
  );
}

function resolveDescriptorChoiceValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  raw: string | null | undefined,
): string | undefined {
  const trimmed = trimOrNull(raw);
  if (!trimmed) {
    return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.length === 0) {
    return trimmed;
  }
  if (
    descriptor.promptInjectedValues?.includes(trimmed) &&
    descriptor.options.some((option) => option.id === trimmed)
  ) {
    return descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.some((option) => option.id === trimmed)) {
    return trimmed;
  }
  return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
}

function cloneDescriptor(descriptor: ProviderOptionDescriptor): ProviderOptionDescriptor {
  return descriptor.type === "select"
    ? {
        ...descriptor,
        options: [...descriptor.options],
        ...(descriptor.promptInjectedValues
          ? { promptInjectedValues: [...descriptor.promptInjectedValues] }
          : {}),
      }
    : { ...descriptor };
}

function cloneSelection(selection: ProviderOptionSelection): ProviderOptionSelection {
  return { ...selection };
}

function withDescriptorCurrentValue(
  descriptor: ProviderOptionDescriptor,
  rawCurrentValue: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (descriptor.type === "boolean") {
    if (typeof rawCurrentValue === "boolean") {
      return {
        ...descriptor,
        currentValue: rawCurrentValue,
      };
    }
    return descriptor;
  }
  const currentValue =
    typeof rawCurrentValue === "string"
      ? resolveDescriptorChoiceValue(descriptor, rawCurrentValue)
      : resolveDescriptorChoiceValue(descriptor, descriptor.currentValue);
  if (!currentValue) {
    const { currentValue: _unusedCurrentValue, ...rest } = descriptor;
    return rest;
  }
  return {
    ...descriptor,
    currentValue,
  };
}

export function getProviderOptionDescriptors(input: {
  caps: ModelCapabilities;
  selections?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const { caps, selections } = input;
  const baseDescriptors = (caps.optionDescriptors ?? []).map(cloneDescriptor);

  return baseDescriptors.map((descriptor) =>
    withDescriptorCurrentValue(
      descriptor,
      getRawSelectionValueById(selections, descriptor.id) ?? descriptor.currentValue,
    ),
  );
}

function getReportedOptionValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  if (
    !selection ||
    !reportedSelection ||
    selection.instanceId !== reportedSelection.instanceId ||
    selection.model !== reportedSelection.model ||
    selection.options?.some((option) => option.id === id)
  )
    return undefined;
  return getRawSelectionValueById(reportedSelection.options, id);
}

export function getProviderOptionCurrentValue(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | boolean | undefined {
  if (!descriptor) {
    return undefined;
  }
  // Reported values are display-only; callers that build dispatch options omit this context.
  // A previous turn can report the old effort even after a reset or Settings change.
  // The projected Codex and Claude defaults describe what the next turn will use.
  const projectedEffort =
    descriptor.type === "select" &&
    (descriptor.effortSource !== undefined ||
      ((descriptor.id === "reasoningEffort" || descriptor.id === "effort") &&
        (descriptor.nativeValue !== undefined ||
          descriptor.options.some((choice) => choice.isDefault))));
  const reportedValue = projectedEffort
    ? undefined
    : getReportedOptionValue(descriptor.id, selection, reportedSelection);
  if (reportedValue !== undefined) {
    // OpenCode reports "default" for the base model. Only a named choice can select a stop.
    if (
      reportedValue !== "default" ||
      !isReasoningSelectDescriptor(descriptor) ||
      descriptor.options.some((choice) => choice.id === "default")
    ) {
      return reportedValue;
    }
    if (descriptor.nativeValue) return descriptor.nativeValue;
  }
  if (descriptor.type === "boolean") {
    return descriptor.currentValue;
  }
  const { currentValue, options } = descriptor;
  if (
    currentValue &&
    (options.length === 0 || options.some((choice) => choice.id === currentValue))
  ) {
    return currentValue;
  }
  return (
    options.find((choice) => choice.isDefault)?.id ??
    options.find((choice) => choice.id === descriptor.nativeValue)?.id
  );
}

export function getProviderOptionCurrentLabel(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return typeof descriptor.currentValue === "boolean"
      ? descriptor.currentValue
        ? "On"
        : "Off"
      : undefined;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return (
    descriptor.options.find((option) => option.id === currentValue)?.label ??
    (getReportedOptionValue(descriptor.id, selection, reportedSelection) === "default" &&
    !isReasoningSelectDescriptor(descriptor)
      ? "Default"
      : undefined)
  );
}

export function buildProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!descriptors || descriptors.length === 0) {
    return undefined;
  }

  const nextSelections: Array<ProviderOptionSelection> = [];

  for (const descriptor of descriptors) {
    const value = getProviderOptionCurrentValue(descriptor);
    if (typeof value === "string" || typeof value === "boolean") {
      nextSelections.push({ id: descriptor.id, value });
    }
  }

  return nextSelections.length > 0 ? nextSelections : undefined;
}

/** The empty picker value removes the override. It is never a provider option. */
export function reasoningPickerOptions(
  options: Extract<ProviderOptionDescriptor, { type: "select" }>["options"],
): typeof options {
  return [
    ...options.filter((choice) => choice.label.toLowerCase() !== "default"),
    { id: "", label: "Default" },
  ];
}

/**
 * Applies one option change (by descriptor id) and returns the full selection
 * list to store on the model selection, or null when the change doesn't match
 * an advertised descriptor / choice.
 */
export function applyProviderOptionSelection(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  change: ProviderOptionSelection,
  selections?: ReadonlyArray<ProviderOptionSelection> | null,
): ReadonlyArray<ProviderOptionSelection> | null {
  const descriptor = descriptors.find((candidate) => candidate.id === change.id);
  if (!descriptor) {
    return null;
  }
  if (isReasoningSelectDescriptor(descriptor) && change.value === "") {
    return (selections ?? []).filter((option) => option.id !== change.id);
  }
  if (
    (descriptor.type === "boolean" && typeof change.value !== "boolean") ||
    (descriptor.type === "select" &&
      (typeof change.value !== "string" ||
        !descriptor.options.some((option) => option.id === change.value)))
  ) {
    return null;
  }

  const nextDescriptors = descriptors
    .filter(
      (candidate) =>
        candidate.id === change.id ||
        !isReasoningSelectDescriptor(candidate) ||
        selections?.some((option) => option.id === candidate.id),
    )
    .map((candidate) =>
      candidate.id === descriptor.id
        ? {
            ...candidate,
            currentValue: change.value,
          }
        : candidate,
    ) as ReadonlyArray<ProviderOptionDescriptor>;

  return buildProviderOptionSelectionsFromDescriptors(nextDescriptors) ?? [];
}

export function buildExplicitProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!selections || selections.length === 0) {
    return undefined;
  }
  const explicitIds = new Set(selections.map((selection) => selection.id));
  const normalized = buildProviderOptionSelectionsFromDescriptors(descriptors)?.filter(
    (selection) => explicitIds.has(selection.id),
  );
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function isClaudeUltrathinkPrompt(text: string | null | undefined): boolean {
  return typeof text === "string" && /\bultrathink\b/i.test(text);
}

/** Compare Codex model families without changing provider-owned dispatch identifiers. */
export function codexModelFamily(slug: string): string {
  return slug.startsWith("openai.gpt-") ? slug.slice("openai.".length) : slug;
}

export function formatCodexModelName(name: string): string {
  return name.replace(/^gpt/i, "GPT").replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase());
}

export function formatModelSlugName(slug: string): string {
  const separator = slug.lastIndexOf("/") + 1;
  const prefix = slug.slice(0, separator);
  const name = slug.slice(separator);
  if (/^gpt-\d/i.test(name)) return prefix + formatCodexModelName(name);
  if (!/^(claude-(opus|sonnet|haiku|fable)|gemini|grok|composer)-\d/i.test(name)) return slug;
  return (
    prefix +
    name
      .replace(/^(claude-[a-z]+-\d+)-(\d{1,2})(?=-|\[|$)/i, "$1.$2")
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ")
  );
}

export function normalizeModelSlug(
  model: string | null | undefined,
  provider: ProviderDriverKind = DEFAULT_PROVIDER_DRIVER_KIND,
): string | null {
  const trimmed = normalizeCustomModelSlug(model);
  if (!trimmed) {
    return null;
  }

  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[provider] ?? {};
  const aliased = Object.prototype.hasOwnProperty.call(aliases, trimmed)
    ? aliases[trimmed]
    : undefined;
  return typeof aliased === "string" ? aliased : trimmed;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== "string") {
    return null;
  }

  return model.trim() || null;
}

/** A custom model setting with its optional fields resolved. */
export interface CustomModelDefinition {
  readonly slug: string;
  readonly name: string;
  /** Without `optionDescriptors` the model keeps its driver's own options. */
  readonly capabilities: ModelCapabilities | null;
}

const decodeCustomModelCapabilities = Schema.decodeUnknownOption(ModelCapabilities);

/**
 * Read a `customModels` setting into resolved definitions. Accepts the typed
 * union as well as the opaque `providerInstances[id].config` blob clients see,
 * so it tolerates bare slugs, malformed rows, and unparseable capabilities
 * (dropped rather than failing the whole list). Slugs are trimmed and
 * deduplicated, first occurrence wins; `name` falls back to the slug.
 */
export function readCustomModelEntries(value: unknown): CustomModelDefinition[] {
  if (!Array.isArray(value)) return [];
  const entries: CustomModelDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const record =
      typeof raw === "string"
        ? { slug: raw }
        : raw !== null && typeof raw === "object"
          ? (raw as { slug?: unknown; name?: unknown; capabilities?: unknown })
          : null;
    if (!record) continue;
    const slug = normalizeCustomModelSlug(typeof record.slug === "string" ? record.slug : null);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const name =
      (typeof record.name === "string" ? normalizeCustomModelSlug(record.name) : null) ?? slug;
    const capabilities =
      record.capabilities === undefined || record.capabilities === null
        ? null
        : Option.getOrNull(decodeCustomModelCapabilities(record.capabilities));
    entries.push({ slug, name, capabilities });
  }
  return entries;
}

/**
 * Write a definition back to the compact stored shape: a bare slug when it
 * carries nothing custom, otherwise an entry with only the set fields.
 */
export function toCustomModelSetting(entry: CustomModelDefinition): CustomModelSetting {
  const { optionDescriptors = [], ...facts } = entry.capabilities ?? {};
  const capabilities: ModelCapabilities = {
    ...facts,
    ...(optionDescriptors.length > 0 ? { optionDescriptors } : {}),
  };
  const name = entry.name !== entry.slug ? entry.name : undefined;
  const hasCapabilities = Object.keys(capabilities).length > 0;
  if (!name && !hasCapabilities) return entry.slug;
  return {
    slug: entry.slug,
    ...(name ? { name } : {}),
    ...(hasCapabilities ? { capabilities } : {}),
  };
}

export function resolveSelectableModel(
  provider: ProviderDriverKind,
  value: string | null | undefined,
  options: ReadonlyArray<SelectableModelOption>,
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const direct = options.find((option) => option.slug === trimmed);
  if (direct) {
    return direct.slug;
  }

  const byName = options.find((option) => option.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.slug;
  }

  const byAlias = options.find((option) =>
    option.aliases?.some((alias) => alias.toLowerCase() === trimmed.toLowerCase()),
  );
  if (byAlias) {
    return byAlias.slug;
  }

  const normalized = normalizeModelSlug(trimmed, provider);
  if (!normalized) {
    return null;
  }

  const resolved = options.find((option) => option.slug === normalized);
  return resolved ? resolved.slug : null;
}

/** Trim a string, returning null for empty/missing values. */
function trimOrNull<T extends string>(value: T | null | undefined): T | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim() as T;
  return trimmed || null;
}

function cloneSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Array<ProviderOptionSelection> {
  return selections.map(cloneSelection);
}

export function createModelSelection(
  instanceId: ProviderInstanceId,
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection> | null,
): ModelSelection {
  const selections = options ? cloneSelections(options) : [];
  const base: ModelSelection = {
    instanceId,
    model,
  };
  return selections.length > 0 ? { ...base, options: selections } : base;
}

/** A model picker's pick: re-picking the current model keeps its options, another model starts without any. */
export function pickModelSelection(
  current: ModelSelection | null | undefined,
  instanceId: ProviderInstanceId,
  model: string,
): ModelSelection {
  return current?.instanceId === instanceId && current.model === model
    ? current
    : createModelSelection(instanceId, model);
}

/**
 * Returns the effort value if it is a prompt-injected value according to
 * any select descriptor in the given capabilities, or null otherwise.
 *
 * Unlike a single `find`, this checks every descriptor so that the
 * correct descriptor's `promptInjectedValues` list is consulted even when
 * multiple select descriptors exist.
 */
export function resolvePromptInjectedEffort(
  caps: ModelCapabilities,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = trimOrNull(rawEffort);
  if (!trimmed) return null;
  const descriptors = getProviderOptionDescriptors({ caps });
  for (const descriptor of descriptors) {
    if (descriptor.type === "select" && descriptor.promptInjectedValues?.includes(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
  // Keep drafts intact. The Claude adapter counts request offsets from a trimmed message.
  options?: { preserveWhitespace: boolean },
): string {
  const body = options?.preserveWhitespace ? text : text.trim();
  if (effort !== "ultrathink") return body;
  const start = body.trimStart();
  // Prefixing a slash command turns it into plain prose, so Claude never
  // runs it. Command names come from arbitrary file names ("/deploy.prod",
  // "/plugin:skill"), so accept any first token without a second slash;
  // absolute paths like "/home/theo/app.ts" keep the prefix.
  if (!start || /^\/[^\s/]+(?:\s|$)/u.test(start) || start.startsWith("Ultrathink:")) {
    return body;
  }
  return `Ultrathink:\n${body}`;
}

interface ModelVersionLine {
  /** The id with each version replaced by `#`, e.g. `gpt-#-sol` or `claude-opus-#`. */
  readonly line: string;
  readonly version: ReadonlyArray<number>;
}

const MODEL_ID_SEPARATOR = /([-_/:,@ ])/;
const LETTER_PREFIXED_VERSION = /^([a-z]+)(\d+(?:\.\d+)*)$/;
const NUMBER = /^\d+(?:\.\d+)*$/;
/** A parameter count: `30b`, `1.5b`. */
const PARAMETER_SIZE = /^\d+(?:\.\d+)?b$/;
/**
 * How a release runs, not a different product: `grok-4.20-multi-agent` is a Grok 4.20, and
 * Devin's `swe-1-7-medium` is SWE-1.7 at medium effort. `max` stays: it names tiers too.
 */
const RELEASE_MODE =
  /[-_:,](?:non-)?(?:reasoning|thinking)\b|[-_:,]multi-agent\b|[-_:,](?:preview|beta|exp|experimental|latest)\b|[-_:,](?:minimal|low|medium|high|xhigh)$/g;

/**
 * Release numbers read as decimals after the first: 4.20 is 4.2, older than
 * 4.7 (xAI shipped Grok 4.20 before Grok 4.7), and Claude's 4-5 equals 4.5.
 */
function pushVersionParts(version: number[], parts: ReadonlyArray<string>): void {
  for (const part of parts) {
    version.push(version.length === 0 ? Number(part) : Number(`0.${part}`));
  }
}

/**
 * Splits a model id into its line and version, reading the numbers in the
 * id: `gpt-6.1-sol` is version 6.1 of `gpt-#-sol`, `claude-opus-4-5` is 4.5
 * of `claude-opus-#`, `kimi-code/k3.1-pro` is 3.1 of `kimi-code/k#-pro`. A
 * date or snapshot number (four digits or more, no dot) is not a version, so
 * a dated snapshot shares its alias's version. A release mode (reasoning,
 * thinking, multi-agent, preview) stays in its release's line; tiers and
 * sizes (mini, pro, fast, 7b) are lines of their own. A sized id with no
 * version is version 1 of its line (`muse-glimmer-30b`); otherwise null when
 * the id has no version.
 */
function modelVersionLine(id: string): ModelVersionLine | null {
  const line: string[] = [];
  const version: number[] = [];
  let separator = "";
  let inVersion = false;
  let inDate = false;
  const normalized = id.trim().toLowerCase().replace(RELEASE_MODE, "");
  const deepseekId = /(?:^|[-_/:,@ ])deepseek(?:[-_/:,@ ]|$)/.test(normalized);
  for (const part of normalized.split(MODEL_ID_SEPARATOR)) {
    if (part === "") continue;
    if (part.length === 1 && MODEL_ID_SEPARATOR.test(part)) {
      separator += part;
      continue;
    }
    if (NUMBER.test(part)) {
      if (inDate || (part.length >= 4 && !part.includes("."))) {
        inDate = true;
      } else {
        // Consecutive numbers are one version: `4-5` is 4.5.
        if (!inVersion) line.push(separator, "#");
        pushVersionParts(version, part.split("."));
        inVersion = true;
      }
      separator = "";
      continue;
    }
    inDate = false;
    const prefixed = inVersion ? null : LETTER_PREFIXED_VERSION.exec(part);
    if (prefixed) {
      line.push(separator, `${prefixed[1]}#`);
      // DeepSeek's compact `v41` is V4.1; other two-digit versions stay whole.
      const parts =
        deepseekId && prefixed[1] === "v" && prefixed[2] === "41"
          ? ["4", "1"]
          : prefixed[2]!.split(".");
      pushVersionParts(version, parts);
      inVersion = true;
    } else {
      line.push(separator, part);
      inVersion = false;
    }
    separator = "";
  }
  if (version.length === 0) {
    // A sized open-weights id without a version is its line's first release:
    // `muse-glimmer-30b` is 1 of `muse-glimmer-#-30b`, which 1.5 replaces.
    const size = line.findIndex((part, index) => index > 1 && PARAMETER_SIZE.test(part));
    if (size === -1) return null;
    line.splice(size, 0, "#", line[size - 1]!);
    version.push(1);
  }
  return { line: line.join(""), version };
}

function compareVersions(left: ReadonlyArray<number>, right: ReadonlyArray<number>): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The models in a provider's list that a newer version of the same line
 * replaces, mapped to that newest version (the first listed when several
 * share it): `gpt-6-sol` → `gpt-6.1-sol`, `claude-opus-4-5` →
 * `claude-opus-5-5`. Different lines never replace each other, so
 * `gpt-6-astra` stays current beside `gpt-6.1-sol`.
 */
export function supersededModelVersions(
  ids: ReadonlyArray<string>,
  /** Only these ids may replace others (default: all). */
  successors?: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const newest = new Map<
    string,
    { readonly id: string; readonly version: ReadonlyArray<number> }
  >();
  const parsed = ids.map((id) => ({ id, parsed: modelVersionLine(id) }));
  for (const { id, parsed: entry } of parsed) {
    if (entry === null || (successors !== undefined && !successors.has(id))) continue;
    const current = newest.get(entry.line);
    if (current === undefined || compareVersions(entry.version, current.version) > 0) {
      newest.set(entry.line, { id, version: entry.version });
    }
  }
  const superseded = new Map<string, string>();
  for (const { id, parsed: entry } of parsed) {
    if (entry === null) continue;
    const latest = newest.get(entry.line);
    if (latest !== undefined && compareVersions(entry.version, latest.version) < 0) {
      superseded.set(id, latest.id);
    }
  }
  return superseded;
}
