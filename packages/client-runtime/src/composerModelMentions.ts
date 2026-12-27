import { collectModelLinks } from "@t3tools/shared/modelLinks";
import { pickProviderPlanRoute, providerPlanGroupKey } from "./accountRoutes.ts";
import {
  findMakerModel,
  type ModelRoute,
  type ModelRouteMemory,
  type ModelRouteSource,
} from "./modelMakers.ts";
import { createModelPickerCatalog, type ModelPickerCatalogInput } from "./modelPickerCatalog.ts";
import type { ModelPickerSearchableModel } from "./modelSearch.ts";

const MENTION_LIMIT = 4;

/** A space ends a file query. Allow a following plan word for model suggestions only. */
export function detectComposerModelPlanTrigger(text: string, cursor: number) {
  const match = /@([\p{L}\p{N}._-]+ +[\p{L}\p{N}]+)$/u.exec(
    text.slice(Math.max(0, cursor - 128), cursor),
  );
  if (!match) return null;
  const query = match[1]!;
  const rangeStart = cursor - query.length - 1;
  if (rangeStart > 0 && !/\s/u.test(text[rangeStart - 1]!)) return null;
  return { kind: "path" as const, query, rangeStart, rangeEnd: cursor };
}

/** Literal word prefixes in picker order; a bare @ keeps the file menu unchanged. */
export function rankComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ModelPickerSearchableModel,
): T[] {
  return filterComposerModelMentions(candidates, query, toSearchable).slice(0, MENTION_LIMIT);
}

function filterComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ModelPickerSearchableModel,
): T[] {
  const tokens = query
    .toLowerCase()
    .split(/[\s:/-]+/u)
    .filter(Boolean);
  if (tokens.length === 0) return [];
  return candidates.filter((candidate) => {
    const model = toSearchable(candidate);
    const words = [
      model.name,
      model.shortName,
      model.slug,
      model.subProvider,
      model.driverKind,
      model.providerDisplayName,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .split(/[\s:/-]+/u);
    return tokens.every((token) => words.some((word) => word.startsWith(token)));
  });
}

export type ComposerModelCatalogInput = Pick<
  ModelPickerCatalogInput,
  "providerInstances" | "favorites"
> & {
  readonly balanceAccounts?: boolean | undefined;
};

/** Match plans before folding, so a plan word can still select a specific account. */
export function rankComposerModelRoutes<
  T extends ModelRouteSource & { readonly shortName?: string | undefined },
>(
  candidates: ReadonlyArray<T>,
  query: string,
  input: ComposerModelCatalogInput &
    Pick<ModelPickerCatalogInput, "providers"> & { readonly now: number },
  readRouteMemory: () => ModelRouteMemory,
) {
  const catalog = createModelPickerCatalog(candidates, input);
  const matches = filterComposerModelMentions(catalog.sources, query, (source) => ({
    slug: source.slug,
    name: source.name,
    ...(source.shortName ? { shortName: source.shortName } : {}),
    ...(source.subProvider ? { subProvider: source.subProvider } : {}),
    driverKind: source.driver,
    providerDisplayName: source.instanceName,
  }));
  if (!matches.length) return [];
  const favorites = new Map(
    (input.favorites ?? []).map((ref, index) => {
      const resolved = catalog.resolveFavorite(ref) ?? ref;
      return [JSON.stringify([resolved.instanceId, resolved.slug]), index];
    }),
  );
  const rank = (source: T) =>
    favorites.get(JSON.stringify([source.instanceId, source.slug])) ?? Infinity;
  if (favorites.size) matches.sort((a, b) => rank(a) - rank(b));

  // Keep scanning for later accounts of the first four models, even after the menu fills.
  const groups = new Map<string, ModelRoute<T>[]>();
  for (const source of matches) {
    const route = {
      key: `${source.instanceId}\u0000${source.slug}`,
      source,
      sources: [source],
      label: source.instanceName,
    };
    const key = providerPlanGroupKey(route);
    const group = groups.get(key);
    if (group) {
      if (!group.some((entry) => entry.source.instanceId === source.instanceId)) group.push(route);
    } else if (groups.size < MENTION_LIMIT) groups.set(key, [route]);
  }

  const session = { now: input.now, balance: input.balanceAccounts };
  let memory: ModelRouteMemory | undefined;
  return Array.from(groups.values(), (group) => {
    const first = group[0]!.source;
    if (group.length === 1)
      return {
        source: first,
        description: first.instanceName,
      };
    const model = session.balance === false ? findMakerModel(catalog.groups, first) : null;
    const preferred = model ? (memory ??= readRouteMemory())[model.key]?.instanceId : undefined;
    const chosen = pickProviderPlanRoute(group, input.providers, session, undefined, preferred);
    return { source: chosen?.source ?? first, description: "" };
  });
}

/** Prompt text naming a provider instance and model for the agent. No `@`, which the editor would turn into a file chip. */
export function formatComposerModelMention(instanceId: string, model: string): string {
  return `model:${instanceId}/${model}`;
}

export interface ComposerModelMentionOccurrence {
  readonly label?: string;
  readonly instanceId: string;
  readonly model: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

// Instance ids match ProviderInstanceId; model slugs may contain `/`, as in `opencode/anthropic/opus`.
const MODEL_MENTION_PATTERN = /(?<![^\s,(["'])model:([a-zA-Z][a-zA-Z0-9_-]*)\/([^\s,"']+)/gu;
const SENTENCE_PUNCTUATION = ".;:!?";
const CLOSING_BRACKETS: Readonly<Record<string, string>> = { ")": "(", "]": "[" };

function countOf(text: string, char: string): number {
  return text.split(char).length - 1;
}

// Slugs like `foo(bar)` or `GPT-6.1-Sol[1m]` keep balanced brackets; prose wrapping them does not.
function trimModelSlug(slug: string): string {
  let trimmed = slug;
  while (trimmed.length > 0) {
    const last = trimmed.at(-1)!;
    const opening = CLOSING_BRACKETS[last];
    const unbalanced = opening !== undefined && countOf(trimmed, opening) < countOf(trimmed, last);
    if (!SENTENCE_PUNCTUATION.includes(last) && !unbalanced) break;
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function parseOpeningFence(line: string): string | null {
  // Unlike `.`, `[^\n]` accepts the stored \r in CRLF lines.
  const match = /^(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!match) return null;
  const fence = match[1]!;
  const language = match[2]!;
  if (fence.startsWith("`") && language.includes("`")) return null;
  return fence;
}

function isClosingFence(line: string, fence: string): boolean {
  const match = /^(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
  if (!match) return false;
  const run = match[1]!;
  return run[0] === fence[0] && run.length >= fence.length;
}

/** The code blocks the composer draws: fences at the start of a line, closed or not. */
function composerCodeBlockRanges(
  text: string,
): ReadonlyArray<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let open: { fence: string; start: number } | null = null;
  let offset = 0;
  for (const line of text.split("\n")) {
    const end = offset + line.length;
    if (open === null) {
      const fence = parseOpeningFence(line);
      if (fence !== null) open = { fence, start: offset };
    } else if (isClosingFence(line, open.fence)) {
      ranges.push({ start: open.start, end });
      open = null;
    }
    offset = end + 1;
  }
  if (open !== null) ranges.push({ start: open.start, end: text.length });
  return ranges;
}

/** Finds the `model:<instance>/<model>` references that `formatComposerModelMention` writes. */
export function collectComposerModelMentions(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  const links = collectModelLinks(text);
  if (!text.includes("model:")) return links;
  const occurrences: ComposerModelMentionOccurrence[] = [];
  for (const match of text.matchAll(MODEL_MENTION_PATTERN)) {
    const instanceId = match[1]!;
    const model = trimModelSlug(match[2]!);
    if (model.length === 0) continue;
    const start = match.index;
    const end = start + "model:".length + instanceId.length + 1 + model.length;
    occurrences.push({ instanceId, model, source: text.slice(start, end), start, end });
  }
  return [...occurrences, ...links].sort((a, b) => a.start - b.start);
}

/** Leaves out mentions in fenced code blocks, where the web composer and sent messages show plain code. */
export function collectModelMentionsOutsideCodeBlocks(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  const mentions = collectComposerModelMentions(text);
  if (mentions.length === 0) return mentions;
  const codeBlocks = composerCodeBlockRanges(text);
  if (codeBlocks.length === 0) return mentions;
  return mentions.filter(
    (mention) =>
      !codeBlocks.some((block) => mention.start < block.end && mention.end > block.start),
  );
}
